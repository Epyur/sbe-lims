package main

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

type Project struct {
	ID          int64  `json:"id"`
	ParentID    int64  `json:"parent_id"`
	Code        string `json:"code"`
	Name        string `json:"name"`
	Description string `json:"description"`
	IsEkn       bool   `json:"is_ekn"`
	GroupID     int64  `json:"group_id"`
	OwnerEmail  string `json:"owner_email"`
	// EffectiveGroupID — группа видимости с наследованием от основного проекта:
	// подпроект без своей группы принимает группу ближайшего предка, у которого
	// она задана (2026-12-10, прямой запрос владельца). Только чтение: в БД
	// пишется `group_id`, а не это поле — иначе подпроект перестал бы следовать
	// за родителем после первой же правки.
	EffectiveGroupID int64 `json:"effective_group_id"`
	// Триггеры почтового приёма (2026-09-02, прямой запрос пользователя): заявка
	// без своего ЕКН-автопроекта, поступившая по почте, попадает в этот проект,
	// если её ЕКН/отправитель совпал с триггером — см. email_ingest.go
	// findProjectByMailTrigger. Пусто — проект не участвует в авто-маршрутизации
	// (обычное ручное создание через плагин/веб, как и раньше).
	MailTriggerEkn    string `json:"mail_trigger_ekn"`
	MailTriggerSender string `json:"mail_trigger_sender"`
	CreatedAt         string `json:"created_at"`
	UpdatedAt         string `json:"updated_at"`
}

// projectVisibleFor — правило видимости ОДНОГО проекта для пользователя:
// публичный (без группы видимости по всей цепочке), свой (владелец) или
// доступный по группе.
//
// Иерархия доступа не даёт: до 2026-12-10 к списку добавлялись предки видимых
// проектов «чтобы дерево не рвалось», и публичный подпроект (автопроект по ЕКН)
// показывал всем закрытого родителя — живая жалоба: fireservice@tn.ru видел
// PVC MEMBRANE (группа 2, в которой его нет). Теперь закрытый проект виден
// только по своему правилу, а публичный подпроект наследует его видимость —
// см. effectiveProjects.
func projectVisibleFor(p Project, email string, groupIDs map[int64]bool) bool {
	if p.OwnerEmail == email {
		return true
	}
	if p.EffectiveGroupID == 0 {
		return true
	}
	return groupIDs[p.EffectiveGroupID]
}

// effectiveProjects возвращает копии проектов с заполненным EffectiveGroupID:
// подпроект без своей группы видимости принимает группу основного проекта —
// ближайшего предка, у которого группа задана. Своя группа сильнее родительской
// (иначе публичный родитель рассекретил бы закрытый подпроект). Цикл в
// parent_id (испорченные данные) ограничен глубиной и группу не наследует.
func effectiveProjects(all []Project) []Project {
	byID := make(map[int64]Project, len(all))
	for _, p := range all {
		byID[p.ID] = p
	}
	memo := make(map[int64]int64, len(all))
	var resolve func(id int64, depth int) int64
	resolve = func(id int64, depth int) int64 {
		if g, ok := memo[id]; ok {
			return g
		}
		p, ok := byID[id]
		if !ok {
			return 0
		}
		g := p.GroupID
		if g == 0 && p.ParentID != 0 && depth <= len(all) {
			g = resolve(p.ParentID, depth+1)
		}
		memo[id] = g
		return g
	}
	out := make([]Project, len(all))
	for i, p := range all {
		p.EffectiveGroupID = resolve(p.ID, 0)
		out[i] = p
	}
	return out
}

// visibleProjectsFor — чистая функция: какие проекты видит не-admin. Порядок
// исходного списка сохраняется (он приходит ORDER BY id).
func visibleProjectsFor(all []Project, email string, groupIDs map[int64]bool) []Project {
	visible := make([]Project, 0, len(all))
	for _, p := range all {
		if projectVisibleFor(p, email, groupIDs) {
			visible = append(visible, p)
		}
	}
	return visible
}

// loadVisibleProjects возвращает проекты, видимые пользователю: публичные, его
// собственные, доступные по группе (член группы) или все для админа.
func (s *Server) loadVisibleProjects(ctx context.Context, email string) ([]Project, error) {
	role, err := s.effectiveRole(ctx, appIDFromEnv(), email)
	if err != nil {
		return nil, err
	}
	all, err := s.loadAllProjects(ctx)
	if err != nil {
		return nil, err
	}
	if roleRank(role) >= roleRank("admin") {
		return all, nil
	}
	// Ошибка проверки членства возвращается наружу, а НЕ превращается в «проектов
	// нет» (так было до 2026-09-21): сбой базы отдавал клиенту пустой список
	// проектов как правду, плагин затирал им свой кэш — и в форме заявки было
	// нечего выбрать до следующего удачного pull. Пусть лучше синхронизация
	// честно откажет: прежний кэш тогда останется на месте.
	groupIDs, err := s.groupIDsOf(ctx, email)
	if err != nil {
		log.Printf("loadVisibleProjects: group membership: %v", err)
		return nil, err
	}
	return visibleProjectsFor(all, email, groupIDs), nil
}

// loadAllProjects читает справочник проектов целиком (порядок — по id) и
// заполняет наследуемую группу видимости (см. effectiveProjects).
func (s *Server) loadAllProjects(ctx context.Context) ([]Project, error) {
	all := make([]Project, 0, 64)
	rows, err := s.pool.Query(ctx, `
SELECT id, COALESCE(parent_id, 0), code, name, description, is_ekn,
       COALESCE(group_id, 0), owner_email, mail_trigger_ekn, mail_trigger_sender, created_at, updated_at
FROM projects ORDER BY id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var p Project
		var ca, ua time.Time
		if err := rows.Scan(&p.ID, &p.ParentID, &p.Code, &p.Name, &p.Description,
			&p.IsEkn, &p.GroupID, &p.OwnerEmail, &p.MailTriggerEkn, &p.MailTriggerSender, &ca, &ua); err != nil {
			log.Printf("loadAllProjects scan: %v", err)
			continue
		}
		p.CreatedAt = ca.Format(time.RFC3339Nano)
		p.UpdatedAt = ua.Format(time.RFC3339Nano)
		all = append(all, p)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return effectiveProjects(all), nil
}

// groupIDsOf — группы видимости, в которых состоит пользователь (одним запросом
// вместо проверки на каждый проект).
func (s *Server) groupIDsOf(ctx context.Context, email string) (map[int64]bool, error) {
	rows, err := s.pool.Query(ctx, `SELECT group_id FROM group_members WHERE email = $1`, email)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	ids := make(map[int64]bool, 8)
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids[id] = true
	}
	return ids, rows.Err()
}

func (s *Server) handleListProjects(w http.ResponseWriter, r *http.Request) {
	projects, err := s.loadVisibleProjects(r.Context(), currentEmail(r))
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "db error"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"projects": projects})
}

func (s *Server) handleCreateProject(w http.ResponseWriter, r *http.Request) {
	var req struct {
		ParentID          int64  `json:"parent_id"`
		Code              string `json:"code"`
		Name              string `json:"name"`
		Description       string `json:"description"`
		IsEkn             bool   `json:"is_ekn"`
		GroupID           int64  `json:"group_id"`
		MailTriggerEkn    string `json:"mail_trigger_ekn"`
		MailTriggerSender string `json:"mail_trigger_sender"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid json"})
		return
	}
	req.Code = strings.ToUpper(strings.TrimSpace(req.Code))
	req.MailTriggerEkn = strings.TrimSpace(req.MailTriggerEkn)
	req.MailTriggerSender = strings.ToLower(strings.TrimSpace(req.MailTriggerSender))
	if req.Code == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "code is required"})
		return
	}
	if req.ParentID > 0 {
		var parentExists bool
		if err := s.pool.QueryRow(r.Context(),
			`SELECT EXISTS(SELECT 1 FROM projects WHERE id = $1)`, req.ParentID).Scan(&parentExists); err != nil || !parentExists {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "parent project not found"})
			return
		}
	}
	if req.GroupID > 0 {
		var groupExists bool
		if err := s.pool.QueryRow(r.Context(),
			`SELECT EXISTS(SELECT 1 FROM groups WHERE id = $1)`, req.GroupID).Scan(&groupExists); err != nil || !groupExists {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "group not found"})
			return
		}
	}
	email := currentEmail(r)
	var id int64
	var parentID any
	if req.ParentID > 0 {
		parentID = req.ParentID
	}
	err := s.pool.QueryRow(r.Context(), `
INSERT INTO projects (parent_id, code, name, description, is_ekn, group_id, owner_email, mail_trigger_ekn, mail_trigger_sender)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
ON CONFLICT (code) DO NOTHING RETURNING id`,
		parentID, req.Code, req.Name, req.Description, req.IsEkn, nullableID(req.GroupID), email,
		req.MailTriggerEkn, req.MailTriggerSender).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		writeJSON(w, http.StatusConflict, map[string]any{"error": "code already exists"})
		return
	}
	if err != nil {
		log.Printf("create project: %v", err)
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "db error"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"id": id})
}

func (s *Server) handleUpdateProject(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid id"})
		return
	}
	var req struct {
		ParentID          *int64  `json:"parent_id"`
		Code              string  `json:"code"`
		Name              string  `json:"name"`
		Description       string  `json:"description"`
		IsEkn             *bool   `json:"is_ekn"`
		GroupID           *int64  `json:"group_id"`
		MailTriggerEkn    *string `json:"mail_trigger_ekn"`
		MailTriggerSender *string `json:"mail_trigger_sender"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid json"})
		return
	}
	if req.MailTriggerEkn != nil {
		trimmed := strings.TrimSpace(*req.MailTriggerEkn)
		req.MailTriggerEkn = &trimmed
	}
	if req.MailTriggerSender != nil {
		trimmed := strings.ToLower(strings.TrimSpace(*req.MailTriggerSender))
		req.MailTriggerSender = &trimmed
	}

	if req.GroupID != nil && *req.GroupID > 0 {
		var groupExists bool
		if err := s.pool.QueryRow(r.Context(),
			`SELECT EXISTS(SELECT 1 FROM groups WHERE id = $1)`, *req.GroupID).Scan(&groupExists); err != nil || !groupExists {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "group not found"})
			return
		}
	}

	var ownerEmail string
	if err := s.pool.QueryRow(r.Context(),
		`SELECT owner_email FROM projects WHERE id = $1`, id).Scan(&ownerEmail); err != nil {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "project not found"})
		return
	}
	email := currentEmail(r)
	role, err := s.effectiveRole(r.Context(), appIDFromEnv(), email)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "db error"})
		return
	}
	if ownerEmail != email && roleRank(role) < roleRank("admin") {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "forbidden: not owner"})
		return
	}

	// Смена родительского проекта (2026-09-02, «ЦУП Веб» — первый клиент, вообще
	// позволяющий менять parent_id ПОСЛЕ создания; плагин задаёт его только при
	// создании, поэтому раньше эта проверка была не нужна). Без неё проект можно
	// сделать потомком самого себя или своего же потомка — цикл в дереве.
	if req.ParentID != nil && *req.ParentID > 0 {
		if *req.ParentID == id {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "project cannot be its own parent"})
			return
		}
		descendants, err := s.projectAndDescendants(r.Context(), id)
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "db error"})
			return
		}
		for _, d := range descendants {
			if d == *req.ParentID {
				writeJSON(w, http.StatusBadRequest, map[string]any{"error": "cannot move project into itself or its descendant"})
				return
			}
		}
	}

	req.Code = strings.ToUpper(strings.TrimSpace(req.Code))
	if req.Code != "" {
		var taken bool
		if err := s.pool.QueryRow(r.Context(),
			`SELECT EXISTS(SELECT 1 FROM projects WHERE code = $1 AND id <> $2)`, req.Code, id).Scan(&taken); err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "db error"})
			return
		}
		if taken {
			writeJSON(w, http.StatusConflict, map[string]any{"error": "code already exists"})
			return
		}
	}

	_, err = s.pool.Exec(r.Context(), `
UPDATE projects SET
	parent_id = CASE WHEN $2 = 0 THEN NULL ELSE COALESCE($2, parent_id) END,
	code = CASE WHEN $3 = '' THEN code ELSE $3 END,
	name = CASE WHEN $4 = '' THEN name ELSE $4 END,
	description = $5,
	is_ekn = COALESCE($6, is_ekn),
	group_id = CASE WHEN $7 = 0 THEN NULL ELSE COALESCE($7, group_id) END,
	mail_trigger_ekn = COALESCE($8, mail_trigger_ekn),
	mail_trigger_sender = COALESCE($9, mail_trigger_sender),
	updated_at = now()
WHERE id = $1`, id, req.ParentID, req.Code, req.Name, req.Description, req.IsEkn, req.GroupID,
		req.MailTriggerEkn, req.MailTriggerSender)
	if err != nil {
		log.Printf("update project: %v", err)
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "db error"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// handleDeleteProject удаляет проект. Тот же owner-or-admin паттерн, что и
// handleUpdateProject выше. FK requests.project_id/projects.parent_id — обычные
// REFERENCES без ON DELETE (см. AGENTS.md 2026-09-04) — удаление проекта, на
// который что-то ссылается, упало бы ошибкой БД; вместо этого считаем ссылки
// заранее и отвечаем понятным 409 на русском.
func (s *Server) handleDeleteProject(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid id"})
		return
	}

	var ownerEmail string
	if err := s.pool.QueryRow(r.Context(),
		`SELECT owner_email FROM projects WHERE id = $1`, id).Scan(&ownerEmail); err != nil {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "project not found"})
		return
	}
	email := currentEmail(r)
	role, err := s.effectiveRole(r.Context(), appIDFromEnv(), email)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "db error"})
		return
	}
	if ownerEmail != email && roleRank(role) < roleRank("admin") {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "forbidden: not owner"})
		return
	}

	var requestCount, subprojectCount int
	if err := s.pool.QueryRow(r.Context(),
		`SELECT COUNT(*) FROM requests WHERE project_id = $1`, id).Scan(&requestCount); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "db error"})
		return
	}
	if err := s.pool.QueryRow(r.Context(),
		`SELECT COUNT(*) FROM projects WHERE parent_id = $1`, id).Scan(&subprojectCount); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "db error"})
		return
	}
	if requestCount > 0 || subprojectCount > 0 {
		writeJSON(w, http.StatusConflict, map[string]any{"error": projectDeleteConflictMessage(requestCount, subprojectCount)})
		return
	}

	if _, err := s.pool.Exec(r.Context(), `DELETE FROM projects WHERE id = $1`, id); err != nil {
		log.Printf("delete project: %v", err)
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "db error"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// projectDeleteConflictMessage — русское сообщение 409 для handleDeleteProject:
// называет только ненулевые счётчики (см. спеку — "омитить тот счётчик, который
// равен нулю, грамматически").
func projectDeleteConflictMessage(requestCount, subprojectCount int) string {
	parts := make([]string, 0, 2)
	if requestCount > 0 {
		parts = append(parts, strconv.Itoa(requestCount)+" "+ruPlural(requestCount, "заявка", "заявки", "заявок"))
	}
	if subprojectCount > 0 {
		parts = append(parts, strconv.Itoa(subprojectCount)+" "+ruPlural(subprojectCount, "подпроект", "подпроекта", "подпроектов"))
	}
	return "нельзя удалить проект: на него ссылаются " + strings.Join(parts, " и ")
}

// ruPlural — русское согласование числительного (1 заявка / 2 заявки / 5 заявок).
func ruPlural(n int, one, few, many string) string {
	n = n % 100
	if n >= 11 && n <= 14 {
		return many
	}
	switch n % 10 {
	case 1:
		return one
	case 2, 3, 4:
		return few
	default:
		return many
	}
}

// projectAndDescendants возвращает id проекта и всех его потомков (для защиты
// от цикла при смене parent_id — зеркало photo-service folderAndDescendants).
func (s *Server) projectAndDescendants(ctx context.Context, rootID int64) ([]int64, error) {
	rows, err := s.pool.Query(ctx, `SELECT id, parent_id FROM projects`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	children := map[int64][]int64{}
	for rows.Next() {
		var id int64
		var parent *int64
		if err := rows.Scan(&id, &parent); err != nil {
			return nil, err
		}
		if parent != nil {
			children[*parent] = append(children[*parent], id)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	ids := []int64{rootID}
	queue := []int64{rootID}
	for len(queue) > 0 {
		p := queue[0]
		queue = queue[1:]
		for _, c := range children[p] {
			ids = append(ids, c)
			queue = append(queue, c)
		}
	}
	return ids, nil
}
