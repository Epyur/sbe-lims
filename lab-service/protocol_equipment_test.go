package main

import (
	"strings"
	"testing"
	"time"
)

func TestParseProtocolDateBothFormats(t *testing.T) {
	cases := map[string]string{
		"2026-12-03": "03.12.2026",
		"03.12.2026": "03.12.2026",
		"":           "",
		"не дата":    "",
	}
	for in, want := range cases {
		got := formatEquipmentDate(in)
		if got != want {
			t.Errorf("formatEquipmentDate(%q) = %q, want %q", in, got, want)
		}
	}
	if _, ok := parseProtocolDate("07.08.2026"); !ok {
		t.Error("parseProtocolDate не разобрал DD.MM.YYYY (живой формат requests.exp_date)")
	}
}

func TestScalarCalibrationAttributesSkipsCurve(t *testing.T) {
	cfg := &MethodConfig{CalibrationAttributes: []map[string]any{
		{"id": "coefficient", "name": "Коэффициент поправки", "data_type": "float"},
		{"id": "heat_flow_curve", "name": "Кривая", "data_type": "curve"},
		{"id": "", "name": "без id"},
	}}
	ids, labels := scalarCalibrationAttributes(cfg)
	if len(ids) != 1 || ids[0] != "coefficient" {
		t.Fatalf("ids = %v, want [coefficient]", ids)
	}
	if labels[calibrationAttrFieldID("coefficient")] != "Коэффициент поправки" {
		t.Errorf("подпись атрибута калибровки не попала в карту: %v", labels)
	}
	if _, ok := labels[calibrationAttrFieldID("heat_flow_curve")]; ok {
		t.Error("curve-атрибут не должен предлагаться текстовой колонкой")
	}
}

func TestEquipmentRowValuesMainAndSI(t *testing.T) {
	interval := 12
	eq := Equipment{
		ID: 1, Code: "ИН/01/1/2/ПИВ", Name: "Печь", SerialNumber: "20",
		Location: "Лаборатория", Responsible: "Иванов", Status: "В работе",
		CommissionedAt: "2020-01-15", ServiceLife: "10 лет",
		VerificationCertNumber: "А-1", VerificationCertDate: "2025-01-01",
		VerificationActNumber: "П-1", VerificationActDate: "2025-02-01",
		VerificationExpiryDate: "2027-10-18", LastCalibration: "2026-08-28",
		NextCalibration: "2027-08-28", CalibrationIntervalMonths: &interval,
	}
	si := Equipment{
		ID: 2, Code: "00-00000906", Name: "Термопара", SerialNumber: "9160924",
		Type: "auxiliary", MeasurementRange: "0…+1100 °C", Accuracy: "Класс допуска 1,0",
		VerificationExpiryDate: "2028-04-19",
	}
	cal := &equipmentCalibration{
		CalibratedAt: time.Date(2026, 8, 28, 0, 0, 0, 0, time.UTC),
		AmbTemp:      "22", AmbPres: "101,2", AmbMoist: "56", Result: "годен",
		Values: map[string]any{"coefficient": 1.004},
	}

	mainRow := equipmentRowValues(eq, cal, []string{"coefficient"})
	for key, want := range map[string]string{
		"name": "Печь", "code": "ИН/01/1/2/ПИВ", "serial_number": "20",
		"verification_expiry_date": "18.10.2027", "commissioned_at": "15.01.2020",
		"calibration_interval_months": "12", "calibration.date": "28.08.2026",
		"calibration.amb_temp": "22", "calibration.amb_pres": "101,2",
		"calibration.amb_moist": "56", "calibration.result": "годен",
		"calibration.attr.coefficient": "1.00",
	} {
		if got := mainRow[key]; got != want {
			t.Errorf("main row %q = %q, want %q", key, got, want)
		}
	}

	siRow := equipmentRowValues(si, nil, nil)
	if siRow["type"] != "Вспомогательное" {
		t.Errorf("type = %q, want Вспомогательное", siRow["type"])
	}
	if siRow["measurement_range"] != "0…+1100 °C" || siRow["accuracy"] != "Класс допуска 1,0" {
		t.Errorf("поля СИ потеряны: %v", siRow)
	}
	if siRow["calibration.date"] != "" {
		t.Errorf("без калибровки дата должна быть пустой, got %q", siRow["calibration.date"])
	}
}

func TestEquipmentColumnLabel(t *testing.T) {
	labels := map[string]string{"calibration.attr.coefficient": "Коэффициент поправки"}
	if got := equipmentColumnLabel(TableColumn{Kind: "sequential"}, false, labels); got != "№ п/п" {
		t.Errorf("sequential = %q", got)
	}
	if got := equipmentColumnLabel(TableColumn{Kind: "equipment", AttributeID: "verification_expiry_date"}, false, labels); got != "Дата следующей аттестации" {
		t.Errorf("equipment label = %q", got)
	}
	if got := equipmentColumnLabel(TableColumn{Kind: "equipment", AttributeID: "verification_expiry_date"}, true, labels); got != "Дата очередной поверки" {
		t.Errorf("si label = %q", got)
	}
	if got := equipmentColumnLabel(TableColumn{Kind: "equipment", AttributeID: "calibration.attr.coefficient"}, true, labels); got != "Коэффициент поправки" {
		t.Errorf("calibration attr label = %q", got)
	}
	if got := equipmentColumnLabel(TableColumn{Kind: "equipment", AttributeID: "name"}, true, labels); got != "Наименование и тип СИ" {
		t.Errorf("si name label = %q", got)
	}
	if got := equipmentColumnLabel(TableColumn{Kind: "equipment", AttributeID: "name", Label: "Своя подпись"}, false, labels); got != "Своя подпись" {
		t.Errorf("явная подпись = %q", got)
	}
}

func TestRenderEquipmentTableHTML(t *testing.T) {
	cols := []TableColumn{
		{Kind: "sequential"},
		{Kind: "equipment", AttributeID: "name"},
		{Kind: "equipment", AttributeID: "code"},
		{Kind: "equipment", AttributeID: "serial_number"},
		{Kind: "equipment", AttributeID: "verification_expiry_date"},
	}
	rows := []equipmentRow{{
		"name": "Печь", "code": "ИН/01/1/2/ПИВ", "serial_number": "20",
		"verification_expiry_date": "18.10.2027",
	}}
	got := renderEquipmentTableHTML(cols, rows, false, nil)
	for _, want := range []string{
		"<th>№ п/п</th>", "<th>Наименование оборудования</th>", "<th>Инвентарный номер</th>",
		"<th>Заводской номер</th>", "<th>Дата следующей аттестации</th>",
		"<td>1</td>", "<td class=\"left\">Печь</td>", "<td>ИН/01/1/2/ПИВ</td>", "<td>20</td>", "<td>18.10.2027</td>",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("HTML не содержит %q:\n%s", want, got)
		}
	}
	if renderEquipmentTableHTML(cols, nil, false, nil) != "" {
		t.Error("пустая таблица (нет строк) не должна рендериться")
	}
}

func TestRenderEquipmentTableDocxHasTblGrid(t *testing.T) {
	cols := []TableColumn{
		{Kind: "sequential"},
		{Kind: "equipment", AttributeID: "name"},
	}
	rows := []equipmentRow{{"name": "Печь"}}
	got := renderEquipmentTableDocx(cols, rows, false, nil)
	if !strings.Contains(got, "<w:tblGrid>") {
		t.Error("DOCX-таблица обязана содержать <w:tblGrid> (иначе Word считает файл повреждённым)")
	}
	if strings.Count(got, "<w:gridCol/>") != len(cols) {
		t.Errorf("gridCol = %d, want %d", strings.Count(got, "<w:gridCol/>"), len(cols))
	}
	if !strings.Contains(got, "Печь") {
		t.Error("DOCX не содержит значение строки")
	}
}

func TestBlocksNeedEquipment(t *testing.T) {
	no := []DocumentBlock{{Content: []RichNode{{Type: "table"}, {Type: "paragraph"}}}}
	if blocksNeedEquipment(no) {
		t.Error("таблица серий/абзац не требуют загрузки оборудования")
	}
	yesEq := []DocumentBlock{{Content: []RichNode{{Type: "equipment_table"}}}}
	if !blocksNeedEquipment(yesEq) {
		t.Error("equipment_table требует загрузки оборудования")
	}
	yesSi := []DocumentBlock{{Content: []RichNode{{Type: "si_table"}}}}
	if !blocksNeedEquipment(yesSi) {
		t.Error("si_table требует загрузки оборудования")
	}
}

func TestRenderNodeEquipmentTableSwitch(t *testing.T) {
	ctx := testCtx()
	ctx.equipmentRows = []equipmentRow{{"name": "Печь"}}
	ctx.siRows = []equipmentRow{{"name": "Термопара", "measurement_range": "0…+1100 °C"}}
	cols := []TableColumn{{Kind: "sequential"}, {Kind: "equipment", AttributeID: "name"}}

	htmlEq := renderNodeHTML(ctx, RichNode{Type: "equipment_table", Columns: cols})
	if !strings.Contains(htmlEq, "Печь") || strings.Contains(htmlEq, "Термопара") {
		t.Errorf("equipment_table должен печатать только основное оборудование:\n%s", htmlEq)
	}
	htmlSi := renderNodeHTML(ctx, RichNode{Type: "si_table", Columns: cols})
	if !strings.Contains(htmlSi, "Термопара") || strings.Contains(htmlSi, "Печь") {
		t.Errorf("si_table должен печатать только средства измерения:\n%s", htmlSi)
	}
	docx := renderNodeDocx(ctx, RichNode{Type: "si_table", Columns: cols})
	if !strings.Contains(docx, "<w:tblGrid>") || !strings.Contains(docx, "Термопара") {
		t.Error("DOCX si_table не собрался")
	}
	if got := renderNodeHTML(ctx, RichNode{Type: "equipment_table", Columns: nil}); got != "" {
		t.Errorf("таблица без колонок не должна рендериться, got %q", got)
	}
}

func TestMergeMainEquipmentIDs(t *testing.T) {
	series := []seriesValuesRow{{EquipmentID: 3}, {EquipmentID: 0}, {EquipmentID: 4}, {EquipmentID: 3}}
	got := mergeMainEquipmentIDs([]int64{1, 2, 3}, series)
	want := []int64{1, 2, 3, 4}
	if len(got) != len(want) {
		t.Fatalf("merge = %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("merge = %v, want %v", got, want)
		}
	}
	if got := mergeMainEquipmentIDs(nil, nil); len(got) != 0 {
		t.Errorf("пустой метод/серии = %v, want []", got)
	}
}

func TestExperimentDateForRequestPrecedence(t *testing.T) {
	req := &Request{ExpDate: "2026-11-20", CreatedAt: "2026-11-25T10:00:00Z"}
	series := []seriesValuesRow{
		{Values: map[string]any{"exp_date": "01.12.2026"}},
		{Values: map[string]any{}},
	}
	got := experimentDateForRequest(series, req)
	if got.Format("2006-01-02") != "2026-12-01" {
		t.Errorf("последняя заполненная серия должна побеждать: %s", got.Format("2006-01-02"))
	}
	got = experimentDateForRequest(nil, req)
	if got.Format("2006-01-02") != "2026-11-20" {
		t.Errorf("фоллбэк на requests.exp_date: %s", got.Format("2006-01-02"))
	}
	req.ExpDate = ""
	got = experimentDateForRequest(nil, req)
	if got.Format("2006-01-02") != "2026-11-25" {
		t.Errorf("фоллбэк на created_at: %s", got.Format("2006-01-02"))
	}
}
