package main

import (
	"context"
	"encoding/json"
	"fmt"
	"html"
	"log"
	"strconv"
	"strings"
	"time"
)

// ---- Таблицы «Список оборудования» и «Список средств измерения» (2026-12-10) ----
//
// См. docs/superpowers/specs/2026-12-10-lims-equipment-si-protocol-tables-design.md
// и макет docs/mockups/2026-12-09-equipment-si-tables-mockup.html. Форма повторяет
// реальный протокол № 00 ск/и-2026 (раздел 5): две таблицы, одна строка = одна
// единица оборудования.
//
// Каталог полей дублирован вручную в sbe-lims (block-editor.ts,
// EQUIPMENT_TABLE_FIELDS / CALIBRATION_TABLE_FIELDS) — как и SYSTEM_PLACEHOLDERS,
// синхронизировать при добавлении.

// equipmentRow — готовая строка таблицы: id поля каталога → уже отформатированное
// значение. Собирается ОДИН РАЗ в buildProtocol (никаких запросов к БД на ячейку —
// прямое требование после разбора claude-5-opus о N+1 в resolvePlaceholder).
type equipmentRow map[string]string

type equipmentFieldDef struct {
	ID     string
	Label  string
	SIOnly bool
}

// equipmentFieldDefs — паспортные поля (колонки обеих таблиц). verification_expiry_date
// имеет разные дефолтные подписи для оборудования и СИ — см. equipmentColumnLabel.
var equipmentFieldDefs = []equipmentFieldDef{
	{ID: "name", Label: "Наименование"},
	{ID: "code", Label: "Инвентарный номер"},
	{ID: "serial_number", Label: "Заводской номер"},
	{ID: "verification_expiry_date", Label: "Дата следующей аттестации"},
	{ID: "type", Label: "Тип"},
	{ID: "status", Label: "Статус"},
	{ID: "location", Label: "Расположение"},
	{ID: "responsible", Label: "Ответственный"},
	{ID: "commissioned_at", Label: "Дата ввода в эксплуатацию"},
	{ID: "service_life", Label: "Нормативный срок эксплуатации"},
	{ID: "verification_cert_number", Label: "Номер сертификата аттестации"},
	{ID: "verification_cert_date", Label: "Дата сертификата аттестации"},
	{ID: "verification_act_number", Label: "Номер акта поверки"},
	{ID: "verification_act_date", Label: "Дата акта поверки"},
	{ID: "last_calibration", Label: "Последняя калибровка"},
	{ID: "next_calibration", Label: "Следующая калибровка"},
	{ID: "calibration_interval_months", Label: "Интервал калибровки, мес."},
	{ID: "measurement_range", Label: "Диапазон измерений", SIOnly: true},
	{ID: "accuracy", Label: "Погрешность / класс точности / цена деления", SIOnly: true},
}

// calibrationFieldDefs — системные поля записи журнала калибровок.
var calibrationFieldDefs = []equipmentFieldDef{
	{ID: "calibration.date", Label: "Дата калибровки"},
	{ID: "calibration.amb_temp", Label: "Температура воздуха при калибровке, °C"},
	{ID: "calibration.amb_pres", Label: "Атмосферное давление при калибровке"},
	{ID: "calibration.amb_moist", Label: "Влажность воздуха при калибровке, %"},
	{ID: "calibration.result", Label: "Результат калибровки"},
}

// calibrationAttrFieldID — id колонки для конкретного calibration_attribute метода.
// Префикс защищает от коллизии с паспортными полями (атрибут с id "code" даст
// "calibration.attr.code", а не "code").
func calibrationAttrFieldID(attrID string) string { return "calibration.attr." + attrID }

func equipmentFieldLabel(id string, si bool) string {
	if id == "name" {
		if si {
			return "Наименование и тип СИ"
		}
		return "Наименование оборудования"
	}
	if id == "verification_expiry_date" {
		if si {
			return "Дата очередной поверки"
		}
		return "Дата следующей аттестации"
	}
	for _, f := range equipmentFieldDefs {
		if f.ID == id && (!f.SIOnly || si) {
			return f.Label
		}
	}
	for _, f := range calibrationFieldDefs {
		if f.ID == id {
			return f.Label
		}
	}
	return id
}

// equipmentColumnLabel — явная подпись колонки, иначе каталог, иначе id. Для
// атрибутов калибровки метода — человекочитаемое имя из конфигуратора (ctx
// хранит его в calibrationLabels, чтобы рендер не парсил конфиг повторно).
func equipmentColumnLabel(col TableColumn, si bool, labels map[string]string) string {
	if col.Label != "" {
		return col.Label
	}
	if col.Kind == "sequential" || col.Kind == "series_no" {
		return "№ п/п"
	}
	if l, ok := labels[col.AttributeID]; ok && l != "" {
		return l
	}
	return equipmentFieldLabel(col.AttributeID, si)
}

// parseProtocolDate — даты в ЛИМС живут в двух форматах: DATE-колонки отдают
// YYYY-MM-DD, а старое поле requests.exp_date встречается как DD.MM.YYYY
// (см. AGENTS.md, п. 5 «Найдено при разборе…»). Оба обязаны разбираться.
func parseProtocolDate(s string) (time.Time, bool) {
	s = strings.TrimSpace(s)
	if s == "" {
		return time.Time{}, false
	}
	for _, layout := range []string{"2006-01-02", "02.01.2006"} {
		if t, err := time.Parse(layout, s); err == nil {
			return t, true
		}
	}
	return time.Time{}, false
}

// formatEquipmentDate — YYYY-MM-DD (как хранится DATE) → DD.MM.YYYY (как в
// протоколе). Пустая/неразобранная строка остаётся пустой.
func formatEquipmentDate(s string) string {
	t, ok := parseProtocolDate(s)
	if !ok {
		return ""
	}
	return t.Format("02.01.2006")
}

// scalarCalibrationAttributes — id и подписи калибровочных атрибутов, годных для
// текстовой колонки. curve исключён по той же причине, что timeseries у обычных
// атрибутов: это массив точек, а не значение ячейки (см. PlaceholderPickerModal).
func scalarCalibrationAttributes(cfg *MethodConfig) (ids []string, labels map[string]string) {
	labels = map[string]string{}
	for _, raw := range cfg.CalibrationAttributes {
		id, _ := raw["id"].(string)
		if id == "" {
			continue
		}
		if dt, _ := raw["data_type"].(string); dt == "curve" {
			continue
		}
		ids = append(ids, id)
		name, _ := raw["name"].(string)
		if name == "" {
			name = id
		}
		labels[calibrationAttrFieldID(id)] = name
	}
	return ids, labels
}

// equipmentCalibration — запись журнала калибровок, уже выбранная по дате.
type equipmentCalibration struct {
	CalibratedAt time.Time
	AmbTemp      string
	AmbPres      string
	AmbMoist     string
	Result       string
	Values       map[string]any
}

// loadEffectiveCalibration — последняя калибровка оборудования для ЭТОГО метода,
// действовавшая на дату испытания. Порядок и допуск method_id IS NULL повторяют
// calibration_curve.go resolveEquipmentCalibrationCurve: иначе протокол и расчёт
// формулы могли бы взять разные записи.
func (s *Server) loadEffectiveCalibration(ctx context.Context, equipmentID, methodID int64, asOf time.Time) *equipmentCalibration {
	var cal equipmentCalibration
	var raw []byte
	var ambTemp, ambPres, ambMoist, result string
	err := s.pool.QueryRow(ctx, `
SELECT calibrated_at, amb_temp, amb_pres, amb_moist, result, values
FROM equipment_calibrations
WHERE equipment_id = $1 AND (method_id = $2 OR method_id IS NULL) AND calibrated_at <= $3
ORDER BY (method_id = $2) DESC, calibrated_at DESC, id DESC LIMIT 1`,
		equipmentID, methodID, asOf).Scan(&cal.CalibratedAt, &ambTemp, &ambPres, &ambMoist, &result, &raw)
	if err != nil {
		return nil
	}
	cal.AmbTemp, cal.AmbPres, cal.AmbMoist, cal.Result = ambTemp, ambPres, ambMoist, result
	if len(raw) > 0 && string(raw) != "{}" {
		_ = json.Unmarshal(raw, &cal.Values)
	}
	return &cal
}

// equipmentRowValues — паспортные поля единицы оборудования + выбранная калибровка.
func equipmentRowValues(eq Equipment, cal *equipmentCalibration, attrIDs []string) equipmentRow {
	typeLabel := "Основное"
	if eq.Type == "auxiliary" {
		typeLabel = "Вспомогательное"
	}
	interval := ""
	if eq.CalibrationIntervalMonths != nil {
		interval = strconv.Itoa(*eq.CalibrationIntervalMonths)
	}
	// Дата следующей аттестации / очередной поверки — в справочнике это
	// verification_expiry_date (срок действия акта поверки); если он не заполнен,
	// показываем рассчитанную сервером next_calibration, чтобы колонка не пустовала.
	expiry := eq.VerificationExpiryDate
	if expiry == "" {
		expiry = eq.NextCalibration
	}
	row := equipmentRow{
		"name":                        eq.Name,
		"code":                        eq.Code,
		"serial_number":               eq.SerialNumber,
		"measurement_range":           eq.MeasurementRange,
		"accuracy":                    eq.Accuracy,
		"type":                        typeLabel,
		"status":                      eq.Status,
		"location":                    eq.Location,
		"responsible":                 eq.Responsible,
		"commissioned_at":             formatEquipmentDate(eq.CommissionedAt),
		"service_life":                eq.ServiceLife,
		"verification_cert_number":    eq.VerificationCertNumber,
		"verification_cert_date":      formatEquipmentDate(eq.VerificationCertDate),
		"verification_act_number":     eq.VerificationActNumber,
		"verification_act_date":       formatEquipmentDate(eq.VerificationActDate),
		"verification_expiry_date":    formatEquipmentDate(expiry),
		"last_calibration":            formatEquipmentDate(eq.LastCalibration),
		"next_calibration":            formatEquipmentDate(eq.NextCalibration),
		"calibration_interval_months": interval,
	}
	if cal != nil {
		row["calibration.date"] = cal.CalibratedAt.Format("02.01.2006")
		row["calibration.amb_temp"] = cal.AmbTemp
		row["calibration.amb_pres"] = cal.AmbPres
		row["calibration.amb_moist"] = cal.AmbMoist
		row["calibration.result"] = cal.Result
		for _, attrID := range attrIDs {
			if v, ok := cal.Values[attrID]; ok {
				row[calibrationAttrFieldID(attrID)] = fmtVal(v)
			}
		}
	}
	return row
}

// methodMainEquipment — основное оборудование метода (method_equipment.role='main').
// В реальном протоколе «Список оборудования» перечисляет ВСЁ оборудование метода
// (печь, сушильный шкаф, приспособление, фотоаппарат), а не только установку,
// записанную в конкретной серии — поэтому основа именно привязка к методу, а
// equipment_id серий лишь дополняет список (легаси/непривязанные случаи).
// Порядок — по коду оборудования (стабильный, не зависит от порядка в БД).
func (s *Server) methodMainEquipment(ctx context.Context, methodID int64, series []seriesValuesRow) []int64 {
	var linked []int64
	rows, err := s.pool.Query(ctx, `
SELECT equipment_id FROM method_equipment
WHERE method_id = $1 AND role = 'main' ORDER BY equipment_id`, methodID)
	if err == nil {
		defer rows.Close()
		for rows.Next() {
			var id int64
			if err := rows.Scan(&id); err == nil && id > 0 {
				linked = append(linked, id)
			}
		}
	}
	out := mergeMainEquipmentIDs(linked, series)
	if len(out) == 0 {
		if id, err := s.resolveSingleMainEquipment(ctx, methodID); err == nil && id > 0 {
			out = []int64{id}
		}
	}
	return out
}

// mergeMainEquipmentIDs — объединение привязанного к методу оборудования и
// equipment_id серий без повторов, с сохранением порядка: сначала привязанные,
// затем встреченные только в сериях (0 — «не указано», пропускается).
func mergeMainEquipmentIDs(linked []int64, series []seriesValuesRow) []int64 {
	seen := make(map[int64]bool, len(linked)+len(series))
	out := make([]int64, 0, len(linked)+len(series))
	for _, id := range linked {
		if id <= 0 || seen[id] {
			continue
		}
		seen[id] = true
		out = append(out, id)
	}
	for _, row := range series {
		if row.EquipmentID <= 0 || seen[row.EquipmentID] {
			continue
		}
		seen[row.EquipmentID] = true
		out = append(out, row.EquipmentID)
	}
	return out
}

// experimentDateForRequest — единая дата испытания для всей заявки: последняя
// серия с заполненным exp_date, затем requests.exp_date, затем created_at заявки
// (детерминированный фоллбэк — не now(), иначе протокол менялся бы при пересборке).
func experimentDateForRequest(series []seriesValuesRow, req *Request) time.Time {
	for i := len(series) - 1; i >= 0; i-- {
		if s, ok := series[i].Values["exp_date"].(string); ok {
			if t, ok := parseProtocolDate(s); ok {
				return t
			}
		}
	}
	if req != nil {
		if t, ok := parseProtocolDate(req.ExpDate); ok {
			return t
		}
		if t, err := time.Parse(time.RFC3339, req.CreatedAt); err == nil {
			return t
		}
		if t, ok := parseProtocolDate(req.CreatedAt); ok {
			return t
		}
	}
	return time.Now()
}

// auxiliaryByMain — привязанные вспомогательные приборы (equipment_links) для
// каждого основного, с дедупликацией: один и тот же прибор может быть прикреплён
// к нескольким основным, в таблице СИ он должен появиться один раз.
func (s *Server) auxiliaryByMain(ctx context.Context, mainIDs []int64) map[int64][]int64 {
	out := make(map[int64][]int64, len(mainIDs))
	if len(mainIDs) == 0 {
		return out
	}
	rows, err := s.pool.Query(ctx, `
SELECT main_equipment_id, auxiliary_equipment_id FROM equipment_links
WHERE main_equipment_id = ANY($1) ORDER BY main_equipment_id, auxiliary_equipment_id`, mainIDs)
	if err != nil {
		log.Printf("protocol equipment: equipment_links: %v", err)
		return out
	}
	defer rows.Close()
	seen := map[int64]bool{}
	for rows.Next() {
		var mainID, auxID int64
		if err := rows.Scan(&mainID, &auxID); err != nil {
			continue
		}
		if seen[auxID] {
			continue
		}
		seen[auxID] = true
		out[mainID] = append(out[mainID], auxID)
	}
	return out
}

// loadEquipmentMap — паспорта всех нужных единиц одним запросом (без N+1).
func (s *Server) loadEquipmentMap(ctx context.Context, ids []int64) map[int64]Equipment {
	out := make(map[int64]Equipment, len(ids))
	if len(ids) == 0 {
		return out
	}
	rows, err := s.pool.Query(ctx, `SELECT `+equipmentColumnsSQL+` FROM equipment WHERE id = ANY($1)`, ids)
	if err != nil {
		log.Printf("protocol equipment: load equipment: %v", err)
		return out
	}
	defer rows.Close()
	for rows.Next() {
		eq, err := scanEquipmentRow(rows)
		if err != nil {
			continue
		}
		out[eq.ID] = eq
	}
	return out
}

// blocksNeedEquipment — есть ли в уже отфильтрованных для вида вывода блоках
// таблица оборудования/СИ. Позволяет не ходить в БД за оборудованием для методов,
// где такие таблицы не настроены (протокол рендерится часто, UI — на каждое открытие).
func blocksNeedEquipment(blocks []DocumentBlock) bool {
	for _, b := range blocks {
		for _, n := range b.Content {
			if n.Type == "equipment_table" || n.Type == "si_table" {
				return true
			}
		}
	}
	return false
}

// buildProtocolEquipment — собирает строки обеих таблиц для одного метода заявки.
// Возвращает equipmentRows (основное) и siRows (привязанные вспомогательные).
func (s *Server) buildProtocolEquipment(ctx context.Context, req *Request, methodID int64, series []seriesValuesRow, cfg *MethodConfig) (eqRows, siRows []equipmentRow) {
	order := s.methodMainEquipment(ctx, methodID, series)
	if len(order) == 0 {
		return nil, nil
	}
	attrIDs, _ := scalarCalibrationAttributes(cfg)
	asOf := experimentDateForRequest(series, req)

	links := s.auxiliaryByMain(ctx, order)
	allIDs := append([]int64(nil), order...)
	for _, mainID := range order {
		allIDs = append(allIDs, links[mainID]...)
	}
	eqs := s.loadEquipmentMap(ctx, allIDs)

	for _, mainID := range order {
		eq, ok := eqs[mainID]
		if !ok {
			continue
		}
		cal := s.loadEffectiveCalibration(ctx, mainID, methodID, asOf)
		eqRows = append(eqRows, equipmentRowValues(eq, cal, attrIDs))

		seenAux := map[int64]bool{}
		for _, auxID := range links[mainID] {
			if seenAux[auxID] {
				continue
			}
			seenAux[auxID] = true
			aux, ok := eqs[auxID]
			if !ok {
				continue
			}
			auxCal := s.loadEffectiveCalibration(ctx, auxID, methodID, asOf)
			siRows = append(siRows, equipmentRowValues(aux, auxCal, attrIDs))
		}
	}
	return eqRows, siRows
}

// equipmentTableHeader — строка заголовков. Отдельно от HTML/DOCX, чтобы оба
// формата гарантированно печатали одинаковые подписи.
func equipmentTableHeaders(columns []TableColumn, si bool, labels map[string]string) []string {
	out := make([]string, len(columns))
	for i, c := range columns {
		out[i] = equipmentColumnLabel(c, si, labels)
	}
	return out
}

// equipmentCellValue — значение одной ячейки. "sequential"/"series_no" — номер
// строки (в этих таблицах каждая строка = единица оборудования, нумерация та же,
// что в образце: отдельная строка чисел под заголовком).
func equipmentCellValue(row equipmentRow, col TableColumn, rowIdx int) string {
	if col.Kind == "sequential" || col.Kind == "series_no" {
		return strconv.Itoa(rowIdx + 1)
	}
	return row[col.AttributeID]
}

func renderEquipmentTableHTML(columns []TableColumn, rows []equipmentRow, si bool, labels map[string]string) string {
	if len(rows) == 0 || len(columns) == 0 {
		return ""
	}
	var b strings.Builder
	b.WriteString("<table>")
	b.WriteString("<tr>")
	for _, h := range equipmentTableHeaders(columns, si, labels) {
		fmt.Fprintf(&b, "<th>%s</th>", html.EscapeString(h))
	}
	b.WriteString("</tr><tr>")
	for i := range columns {
		fmt.Fprintf(&b, "<td>%d</td>", i+1)
	}
	b.WriteString("</tr>")
	for rowIdx, row := range rows {
		b.WriteString("<tr>")
		for _, col := range columns {
			cls := ""
			if col.AttributeID == "name" {
				cls = ` class="left"`
			}
			fmt.Fprintf(&b, "<td%s>%s</td>", cls, html.EscapeString(equipmentCellValue(row, col, rowIdx)))
		}
		b.WriteString("</tr>")
	}
	b.WriteString("</table>")
	return b.String()
}

// docxLeftParagraph — абзац по левому краю. Наименование оборудования/СИ в
// таблицах протокола длинное, по центру читается плохо (в образце — слева).
func docxLeftParagraph(text string) string {
	return fmt.Sprintf(`<w:p><w:pPr><w:jc w:val="left"/></w:pPr><w:r><w:t>%s</w:t></w:r></w:p>`, xmlEscape(text))
}

func renderEquipmentTableDocx(columns []TableColumn, rows []equipmentRow, si bool, labels map[string]string) string {
	if len(rows) == 0 || len(columns) == 0 {
		return ""
	}
	var b strings.Builder
	b.WriteString(`<w:tbl><w:tblPr><w:tblBorders><w:top w:val="single"/><w:left w:val="single"/><w:bottom w:val="single"/><w:right w:val="single"/><w:insideH w:val="single"/><w:insideV w:val="single"/></w:tblBorders></w:tblPr>`)
	b.WriteString(`<w:tblGrid>`)
	for range columns {
		b.WriteString(`<w:gridCol/>`)
	}
	b.WriteString(`</w:tblGrid>`)
	b.WriteString(`<w:tr>`)
	for _, h := range equipmentTableHeaders(columns, si, labels) {
		fmt.Fprintf(&b, `<w:tc>%s</w:tc>`, docxCenteredParagraph(`<w:rPr><w:b/></w:rPr>`, h))
	}
	b.WriteString(`</w:tr><w:tr>`)
	for i := range columns {
		fmt.Fprintf(&b, `<w:tc>%s</w:tc>`, docxCenteredParagraph("", strconv.Itoa(i+1)))
	}
	b.WriteString(`</w:tr>`)
	for rowIdx, row := range rows {
		b.WriteString(`<w:tr>`)
		for _, col := range columns {
			if col.AttributeID == "name" {
				fmt.Fprintf(&b, `<w:tc>%s</w:tc>`, docxLeftParagraph(equipmentCellValue(row, col, rowIdx)))
				continue
			}
			fmt.Fprintf(&b, `<w:tc>%s</w:tc>`, docxCenteredParagraph("", equipmentCellValue(row, col, rowIdx)))
		}
		b.WriteString(`</w:tr>`)
	}
	b.WriteString(`</w:tbl>`)
	return b.String()
}
