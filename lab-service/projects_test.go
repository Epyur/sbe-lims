package main

import "testing"

// Фикстура — форма реального дерева (снимок прод-данных 2026-12-10): закрытый
// проект PVC MEMBRANE, его публичные подпроекты-ЕКН и соседи.
func projectVisibilityFixture() []Project {
	return []Project{
		{ID: 23, Code: "PVC MEMBRANE", GroupID: 2, OwnerEmail: "korotkova.d@tn.ru"},
		{ID: 24, Code: "PVC SAMPLES", GroupID: 4, OwnerEmail: "korotkova.d@tn.ru"},
		{ID: 31, Code: "NIOKR_LR", OwnerEmail: "polishchuk@tn.ru"},
		{ID: 32, Code: "NIOKR_K", ParentID: 31, GroupID: 5, OwnerEmail: "polishchuk@tn.ru"},
		{ID: 38, Code: "PVC НЕВЬЯНСК", GroupID: 7, OwnerEmail: "malkovae@tn.ru"},
		{ID: 40, Code: "076332", ParentID: 23, OwnerEmail: "petrova.t@tn.ru"},
		{ID: 47, Code: "PIR", OwnerEmail: "polishchuk@tn.ru"},
		{ID: 50, Code: "076332-2", ParentID: 40, OwnerEmail: "petrova.t@tn.ru"},
	}
}

func visibleIDs(projects []Project) map[int64]bool {
	ids := make(map[int64]bool, len(projects))
	for _, p := range projects {
		ids[p.ID] = true
	}
	return ids
}

// Живая жалоба 2026-12-10: fireservice@tn.ru видел закрытый PVC MEMBRANE, хотя
// в его группе не состоит, и его публичные подпроекты-ЕКН. Подпроект без своей
// группы принимает правила видимости основного проекта — значит не виден.
func TestVisibleProjectsForStrangerHidesInheritedPrivateProjects(t *testing.T) {
	got := visibleIDs(visibleProjectsFor(effectiveProjects(projectVisibilityFixture()), "fireservice@tn.ru", nil))

	for _, id := range []int64{23, 24, 32, 38, 40, 50} {
		if got[id] {
			t.Errorf("закрытый проект id=%d виден постороннему", id)
		}
	}
	for _, id := range []int64{31, 47} {
		if !got[id] {
			t.Errorf("публичный проект id=%d не виден постороннему", id)
		}
	}
}

// Своя группа подпроекта сильнее группы основного проекта: публичный NIOKR_LR
// (31) не делает NIOKR_K (32, группа 5) публичным.
func TestVisibleProjectsForOwnGroupWinsOverPublicParent(t *testing.T) {
	got := visibleIDs(visibleProjectsFor(effectiveProjects(projectVisibilityFixture()), "stranger@tn.ru", nil))
	if got[32] {
		t.Errorf("подпроект со своей группой стал публичным из-за публичного родителя")
	}

	got = visibleIDs(visibleProjectsFor(effectiveProjects(projectVisibilityFixture()), "mishakin.d@tn.ru", map[int64]bool{5: true}))
	if !got[32] {
		t.Errorf("участник группы 5 не видит проект 32 со своей группой")
	}
	if got[23] || got[40] {
		t.Errorf("участник группы 5 видит чужие закрытые проекты: %v", got)
	}
}

// Группа подпроекта наследуется от БЛИЖАЙШЕГО предка с группой (23 → 40 → 50).
func TestVisibleProjectsForGroupMemberSeesInheritedChain(t *testing.T) {
	got := visibleIDs(visibleProjectsFor(effectiveProjects(projectVisibilityFixture()), "ivanovan@tn.ru", map[int64]bool{2: true}))

	if !got[23] || !got[40] || !got[50] {
		t.Errorf("участник группы 2 не видит проект 23 и его подпроекты: %v", got)
	}
	if got[24] || got[32] {
		t.Errorf("участник группы 2 видит чужие закрытые проекты: %v", got)
	}
}

func TestVisibleProjectsForOwner(t *testing.T) {
	got := visibleIDs(visibleProjectsFor(effectiveProjects(projectVisibilityFixture()), "malkovae@tn.ru", nil))

	if !got[38] {
		t.Errorf("владелец не видит свой закрытый проект 38")
	}
	if got[23] {
		t.Errorf("владелец проекта 38 видит чужой закрытый проект 23")
	}
}

// Родитель у подпроекта НЕ подменяется: клиент рисует такой проект корневым, а
// сохранение формы проекта не должно отвязать его от настоящего родителя.
func TestEffectiveProjectsKeepRealParent(t *testing.T) {
	for _, p := range effectiveProjects(projectVisibilityFixture()) {
		if p.ID == 40 && p.ParentID != 23 {
			t.Errorf("у проекта 40 parent_id = %d, ожидалось 23", p.ParentID)
		}
	}
}

func TestEffectiveGroupInheritance(t *testing.T) {
	byID := make(map[int64]Project)
	for _, p := range effectiveProjects(projectVisibilityFixture()) {
		byID[p.ID] = p
	}
	cases := map[int64]int64{
		23: 2, // своя группа
		31: 0, // публичный
		32: 5, // своя группа сильнее публичного родителя
		40: 2, // наследует от 23
		50: 2, // наследует через 40
	}
	for id, want := range cases {
		if got := byID[id].EffectiveGroupID; got != want {
			t.Errorf("проект %d: effective_group_id = %d, ожидалось %d", id, got, want)
		}
	}
	if byID[40].GroupID != 0 {
		t.Errorf("своя группа проекта 40 изменилась: %d", byID[40].GroupID)
	}
}

// Цикл в parent_id (данные испорчены руками) не должен вешать сервер.
func TestEffectiveGroupSurvivesCycle(t *testing.T) {
	projects := []Project{
		{ID: 1, ParentID: 2},
		{ID: 2, ParentID: 1},
	}
	for _, p := range effectiveProjects(projects) {
		if p.EffectiveGroupID != 0 {
			t.Errorf("проект %d в цикле получил группу %d", p.ID, p.EffectiveGroupID)
		}
	}
}
