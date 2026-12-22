# AGENTS.md — sbe-lims (ЛИМС)

SBE-плагин «ЛИМС» для сотрудников лабораторий: заявки лаборатории (по `lab_members`),
результаты испытаний по сериям, расчёты (DSL-формулы), классификация, статистика, графики,
протоколы (HTML/docx), справочники лаборатории. Клиент lab-service (сервер — канон).
**Дашборд из плагина удалён (2026-08-18)** — будет вынесен в отдельный плагин; серверный
эндпоинт `GET /api/lab/dashboard` оставлен невостребованным (не удалять).

**Бэк — в этой же папке** (`lab-service/`, 2026-08-24, переехал из `server_back/lab-service/`) —
на отдельной ветке `backend` (main этого репозитория — чистый релизный срез кода плагина,
без бэка; см. правило «Бэки в папках плагинов» в корневом `plugins/AGENTS.md`). `lab-service`
общий и для sbe-requests — его `AGENTS.md` содержит указатель сюда.

## Назначение (текущее)

- **Источник данных** — lab-service `https://epyur.fvds.ru` через JWT из ЦУП СБЕ
  (`getService('sbe-apstore').auth.getToken('lab')`, app_id `lab`). Прямые запросы к
  `/api/lab/*` (без локального БД-кэша справочников; заявки/результаты — в памяти вьюхи).
- **Заявки**: список доступных заявок (`GET /requests` — сервер фильтрует по видимости:
  владелец / участник группы / admin / сотрудник лаборатории по `lab_members`), карточка
  с сериями результатов, сменой статуса (`new/received/processing/completed`), графиками
  и протоколом.
- **Результаты**: ввод серии (параметр=значение), сохранение (`POST /results`) —
  сервер автоматически выполняет DSL-формулы/классификацию/статистику; пересчёт серии
  (`POST /results/{series}/calculate`); агрегаты (`GET /results/aggregated`).
- **Справочники**: методы (создание + конфиги formulas/classification/chart_configs/
  input_parameters через JSON-редактор + удаление, всё — admin), испытатели
  (CRUD editor+), оборудование (CRUD editor+), сотрудники лабораторий
  (`lab-members`, admin).
- **Графики**: `GET /requests/{id}/chart/{cfg_id}` → PNG (сервер рендерит по
  `methods.chart_configs`), показываются в карточке заявки.
- **Протокол/выписка/короткий вид** (2026-08-23, блочный редактор — заменил секции
  от 2026-08-22): `POST /requests/{id}/protocol?template=ui|excerpt|protocol&format=html|full`
  → `{html, docx_base64}` (`template` по умолчанию `protocol`; `format=html` — не тратить
  время на DOCX, для карточки результатов/предпросмотра). Документ — блоки форматированного
  текста (абзацы/заголовки/списки/таблицы) с плейсхолдер-чипами (системные данные заявки/
  объекта, атрибуты метода — эксперимента со сверткой avg/min/max/first/last вне таблицы,
  агрегированные как есть); карточка результатов заявки и read-only блок в sbe-requests
  вставляют HTML из `protocol?template=ui&format=html` — прежний отдельный JSON-эндпоинт
  `GET .../short-view` удалён.
- **Точка входа** — магазин: «Установленные → Открыть» (`publishService('sbe-lims', {open})`).
- Вид открывается из ЦУП (`SbeLimsApi extends SbeOpenableApi`), без ribbon.

## Правило: системные атрибуты (2026-08-23)

Данные, общие для ЛЮБОГО метода испытаний (не специфичные для конкретной методики),
заводятся **ОДИН РАЗ в общий каталог**, а не как `MethodAttribute` per-method. Прямое
решение пользователя: "у нас же инвентор он системный, как и другие перечисленные,
зачем их настраивать под каждый метод, заведи эти атрибуты как универсальные, так же
как например «Наименование материала»". Найдено кросс-проверкой реальных писем
Comb/Flam/FlamProp (`json_attr.md`, `mail_records.jsonl`) — метод ГВ по ошибке завёл
`amb_temp`/`amb_pres`/`amb_moist`/`exp_date` как СВОИ атрибуты, хотя эти поля несёт
КАЖДОЕ письмо-результат независимо от метода.

**Текущий каталог** (`SYSTEM_PLACEHOLDERS`, `sbe-lims/src/ui/block-editor.ts`):
`title`/`number`/`object_name`/`ekn`/`owner_email`/`priority`/`test_purpose`/`status`/
`created_at`/`customer_number`/`lab_number`/`target_indicator`/`batch_number`/
`sample_id`/`thickness` (заявка/объект, известны сразу) + `inventor`/`report_date`/
`samples_in_date`/`exp_date`/`amb_temp`/`amb_pres`/`amb_moist` (испытатель/даты/
условия среды — заполняются формой испытателя; до 2026-11-19 их подставлял
приём писем-результатов, теперь письма-результаты не принимаются, см.
lab-service `AGENTS.md`).

**Что автоматически получает новое системное поле** (три поверхности, каталог
дублирован вручную в трёх местах — синхронизировать при добавлении):
1. Доступно как плейсхолдер-чип в блочном редакторе протокола (`SYSTEM_PLACEHOLDERS`
   → `PlaceholderPickerModal`), резолвится сервером (`resolveSystemPlaceholder`,
   lab-service `protocol.go`).
2. **НЕ заводится как `MethodAttribute`** — конфигуратор метода показывает справку
   со списком системных полей прямо над блоком «Атрибуты метода» (переиспользует тот
   же `SYSTEM_PLACEHOLDERS`), чтобы админ не дублировал их вручную на каждом методе.
3. **Автоматически показывается в форме для испытателя** (`renderOperatorFormPreview`)
   — отдельным read-only разделом «Системные данные», ВСЕГДА, независимо от того,
   какие поля админ добавил в `operator_form.fields` для этого метода конкретно;
   `operator_form.fields` содержит только метод-специфичные поля.

**Отличие от метод-специфичных полей с одинаковым ИМЕНЕМ**: не всякое повторяющееся
raw-имя письма — системное. `additional_info`/`substrate`/`mounting_method` тоже
встречаются у нескольких методов (Comb/Flam), но их СОДЕРЖАНИЕ метод-специфично
(разное описание подложки/крепления/наблюдений) — остаются обычными `MethodAttribute`
на каждом методе, где нужны. Критерий системности — значение ОБЪЕКТИВНО одно и то же
независимо от метода (кто испытывал, когда, какая была температура в лаборатории),
а не просто совпадение имени поля в письме.

**Реализация на сервере** (`lab-service`, 2026-08-23): новые колонки `requests.*`
(`inventor_id` FK на `inventors`, `report_date`/`samples_in_date`/`exp_date`/
`amb_temp`/`amb_pres`/`amb_moist` TEXT) вместо generic `values` каждой серии;
`email_ingest.go` — `systemRequestFields` перехватывает канонические имена ДО того,
как они попали бы в атрибуты метода, `applyRequestSystemFields` резолвит имя
испытателя в `inventor_id` точным совпадением по `inventors.name` (не создаёт
испытателя автоматически). См. lab-service `AGENTS.md` за деталями.

## Структура

| Файл | Что это |
|---|---|
| `src/main.ts` | `SbeLimsPlugin`: настройки, syncService, refreshMethods (каталог методов из `GET /api/lab/methods` при открытии вида — не полный pull при onload, 2026-11-25), view, publishService |
| `src/services/sync.service.ts` | `LimsSyncService`: JWT из ЦУП, заявки/результаты/расчёт/справочники/графики/протокол, `moveKanbanCard` (2026-08-24, `POST .../kanban-move`), `listMethods` (2026-11-25 — лёгкий справочник методов для подписей вместо полного `sync/pull`), `listLabMembers(labId?)` (без аргумента — полный список, admin; с `lab_id` — ростер одной лабы, доступен любому её участнику), permissions/me, таймауты 30с, понятные 401/403. sendRequestEmail (2026-10-19) возвращает {ok, queued, already_queued} — сервер только ставит отправку в очередь |
| `src/ui/lims-view.ts` | `LimsView` (тип `sbe-lims-view`): фасад (шапка + сайдбар-дерево + контент). «Все заявки»/«Результаты и протоколы» — один рендер `renderRequests(filter?)` с разными фильтрами по статусу; **«Очередь лаборатории»** (2026-08-24) — Kanban-доска `renderQueueBoard()`, 4 колонки new/received/processing/completed, колонки 2/3 делятся на ячейки по испытателям лабы (`renderPerTesterKanbanColumn`), drag-and-drop + контролы в детали заявки идут через один `performKanbanMove()`; карточка заявки (серии/расчёт/статус-назначение/графики/протокол), «Методы» (список + JSON-редактор конфигов, admin), «Объекты» (только чтение; компактная таблица, название объекта — ссылка на его заявки, 2026-10-18), «Испытатели»/«Оборудование» (список + создание, editor+), «Сотрудники» (список + добавление/удаление, admin). Кнопка «Отправить письмо» (2026-10-19) ставит письмо в очередь: журнал показывает ⏳ в очереди/✅/❌, пока есть pending — кнопка неактивна и журнал опрашивается раз в 3 с |
| `src/ui/settings-tab.ts` | Настройки: apiUrl + «Права доступа» (роли + общий доступ) |
| `src/types/lims.ts` | `LimsRequest` (+ `assigned_to`/`completed_at`, 2026-08-24, Kanban-доска), `Lab`, `LabMethod`, `LabObject`, `MeasurementResult`, `AggregatedResult`, `Inventor`, `Equipment`, `LabMember`, `MethodConfig`, `ProtocolResponse`, `DocumentBlock`/`RichNode`(+`align`/`static_table`/`rows`, 2026-08-24)/`InlineNode`(+`sup`/`sub`, 2026-08-24)/`TableColumn`/`PlaceholderSource`/`PlaceholderAgg`, `OperatorFormField`/`MethodOperatorForm` |
| `src/ui/block-editor.ts` | `renderBlockEditor` — визуальный (WYSIWYG) редактор ОДНОГО блока: строки абзац/заголовок/список/таблица/**статическая таблица** (2026-08-24, `renderStaticTableEditor` — визуальный конструктор, ячейки — mini rich-text), каждая текстовая строка — небольшой `contenteditable` с тулбаром Ж/К/**x²/x₂** (2026-08-24, `execCommand('superscript'/'subscript')`)/🏷Плейсхолдер (чип, `PlaceholderPickerModal`); абзац/заголовок — **выравнивание** (`renderAlignSelect`, 2026-08-24); таблица данных серий — структурный виджет (не contenteditable), колонки атрибутов + "Серия", drag-reorder; **список — drag-reorder пунктов** (2026-08-24) |
| `src/ui/subsup.ts` | `toggleSubSupPalette` (2026-08-24, вынесен из `lims-view.ts`) — юникод-палитра над-/подстрочных символов для plain `<input>` (название атрибута, подпись колонки таблицы) |
| `src/styles.css` | Классы `tn-lims-*` на семантических токенах, `.tn-lims-chip` (плейсхолдер), `.tn-lims-rich-line` (contenteditable-строка), `.tn-lims-kanban*` (2026-08-24, доска) |

## Настройки (data.json)

`apiUrl` (default `https://epyur.fvds.ru`). Роли lab (апп-шкала lab_permissions):
`viewer`(1) < `editor`(2) < `admin`(3) < `superadmin`(4, реализована 2026-08-19).
Лабораторный скоуп — `lab_members(lab_id, email, role)`: `lab_operator` / `lab_admin` /
`lab_auditor` (реализована 2026-08-19, см. таблицу ниже).

## Модель прав ЛИМС (переработка согласована 2026-08-18, основное реализовано 2026-08-19)

| Роль | Где | Возможности | Статус |
|---|---|---|---|
| **superadmin** | `lab_permissions` (новая, выше admin) | Создание лабораторий, назначение admin/superadmin. Видит все лаборатории | ✅ реализовано (сервер) |
| **admin** | `lab_permissions` (существующая) | Видит все лаборатории | ✅ (создание лабораторий у admin забрано — теперь только superadmin) |
| **editor / viewer** | `lab_permissions` (существующие, app-level) | Базовые app-level способности | не менялось |
| **lab_admin** | `lab_members` (per-lab) | Управляет своей лабораторией: сотрудники (`POST/DELETE /lab-members`, включая назначение `lab_admin`), методы (`POST /methods`, `PATCH/DELETE /methods/{id}` в своих лабах), поля своей лабы (`PATCH /labs/{id}`), настройки уведомлений оборудования; в Kanban — права руководителя лабы | ✅ реализовано (2026-08-24; 2026-09-04 — настройки лабы) — `requireLabAdminOf/Any/All/requireAnyLabAdmin` в `lims_refs.go` (app-admin+ или `lab_admin` нужной лабы/лаб), используются в `references.go` (PATCH лабы, создание/удаление методов), `lims_refs.go` (lab-members, PATCH/DELETE методов), `equipment_notify.go` (настройки уведомлений); route-гейты методов/сотрудников/настроек ослаблены до `editor` с проверкой внутри; см. lab-service/AGENTS.md, записи 2026-08-24 и 2026-09-04 |
| **lab_operator** (испытатель) | `lab_members` (per-lab) | Проводит испытания, вносит данные | ✅ (`requireLabAccess`, как было) |
| **lab_auditor** | `lab_members` (новая, per-lab) | Доступ ко всем разделам своей лаборатории, только чтение | ✅ реализовано (`requireLabRead`: результаты/графики/протокол читает, писать не может) |

Сделано на сервере 2026-08-19 (см. lab-service/AGENTS.md, запись «модель ролей»):
роль `superadmin` (`roleRank`, защита от самоповышения в `handleSetPermission`,
`seedOwner` теперь ставит владельца в superadmin), роль `lab_auditor` + разделение
`requireLabAccess`(запись)/`requireLabRead`(чтение), фильтрация `GET /labs` по
видимости, `POST /labs` → superadmin-only. Плагин: `canAdmin`/`canEditRefs` в
`lims-view.ts` учитывают `superadmin`; `settings-tab.ts` (оба — sbe-lims и sbe-requests)
пускают superadmin к панели прав и добавляют `lab_auditor`/`superadmin` в списки ролей.

✅ **Бывший пробел `POST /requests/{id}/status` закрыт 2026-08-26** (см.
lab-service/AGENTS.md): проверяется владелец заявки ИЛИ `requireLabAccess`
(lab_operator/lab_admin/app-admin+ этой лабы); раньше проверялась только видимость
(`requestVisible`).

## Правила

- `catch(e: unknown)` + `errorMessage()`; `requestUrl()` (в `Promise.race` с
  `window.setTimeout`); без `any`; UI на русском; автор — Полищук Евгений (polishchuk@tn.ru).
  Классы `tn-lims-*` / `tn-btn*` / `tn-table` на семантических токенах sbe-core.
- Коммиты/пуши — только по явной команде пользователя.
- **«Фиксируй» = поднять версию (+0.0.1 в `manifest.json` и `package.json`), обновить
  документацию, подготовить сообщение для коммита и СПРОСИТЬ подтверждение commit/push.**
  Не поднимать версию плагина при коммите чисто бэковых изменений в `lab-service/`
  (ветка `backend`), если сам плагин не менялся.
- **Никогда и нигде не использовать «лучше»/«хуже» (и производные: best/worst,
  лучший/худший)** — ни в UI, ни в коде/идентификаторах, ни в комментариях/документации
  (2026-08-22, явное указание пользователя: это оценочные категории, неприменимые к
  объективной оценке результатов испытаний). Только нейтральные сравнительные термины:
  «выше/ниже», «больше/меньше», «максимальное/минимальное». Пример: DSL-функции
  `min_grade`/`max_grade` (не `worst_grade`/`best_grade`), агрегация правил
  классификации `none`/`avg`/`min`/`max` (не `best`/`worst`).

## Состояние на 2026-12-22 (lab-service, ветка `backend`; версия плагина не поднимается)

Основание: план `docs/superpowers/plans/2026-12-22-lims-state-actualization-and-action-plan.md`
(разведка 22.12.2026: чтение кода/сервера + read-only SQL по живой БД `lab`).

- **Гонка `chartFace` (паники 17.12 в отчётах/протоколах) — исправлено и выложено 22.12.**
  `charts.go`: `chartFace` (`font.Face` из `x/image`, не потокобезопасна) использовался
  из `renderChart` одновременно HTTP-запросами и фоновыми воркерами (письма, Telegram);
  17.12 — 2 паники `handleGetReport → reportDocx → renderBlockChartDocx → renderChart →
  drawText` (`sfnt.LoadGlyph`, `index out of range`/`slice bounds`, заявка 1678).
  Добавлены `chartMu sync.Mutex` и `Lock`/`defer Unlock` в начале `renderChart` (все
  обращения к `chartFace` — только внутри `renderChart`). Тест `charts_test.go`
  `TestRenderChartConcurrentSafe` (16 горутин × 10 рендеров): до правки падал паникой
  `slice bounds out of range` и ловил data race под `-race`, после — зелёный (`gofmt`
  изменённых файлов пуст, `go vet ./...`, `go test -count=1 ./...`, `-race` в
  `golang:1.24`). Коммит `backend` `dc85e3a` (запушен), выложено 22.12 13:00 MSK
  (10:00 UTC): образ `eb95f0e271f2…`, `up -d --force-recreate --no-deps lab`,
  `CREATED 2026-12-22T10:00:12Z`, `Restarts=0`, health `{"status":"ok"}`,
  `/api/lab/sync/pull` без ключа 401, `md5` `charts.go` на сервере совпал с локальным
  (`9480f1c271f8886b37b825ac8e566cd6`), в логе паник 0. Откат — тег
  `mailers-lab:pre-chartmu-20261222` (прежний образ `bc64fe603335…`).
- **IMAP-приём — конфигурация исправлена (Этап 0), текущий блокер — аутентификация.**
  `.env`: `LAB_MAIL_IMAP_SERVER=logic-team.pro` (без `:993` — порт добавляет код); в
  compose-блок `lab` добавлен `LAB_MAIL_DEFAULT_PROJECT_CODE: ${LAB_MAIL_DEFAULT_PROJECT_CODE:-}`
  (значение `EML` из `.env`); контейнер `lab` пересоздан 22.12 09:46 UTC. Ошибка
  `too many colons in address` ушла, в логе `email ingest: enabled, polling
  logic-team.pro every 2m0s, folders=[LPITrack]`. **Блокер:** цикл падает с
  `email ingest: cycle: login: Authentication failed` для `fire-lab@logic-team.pro`
  (пароль в `.env` Dovecot не принимает); по `doveadm` папка `LPITrack` пуста
  (`messages=0`, `uidnext=1`, `uidvalidity=1796665040`). Нужна проверка
  пароля/доставки/фильтра владельцем почты.
- **Плейсхолдер IMAP в плагине — выпущен в 1.1.10 (2026-12-22, `main` `0133568`):**
  подсказка поля «IMAP-сервер» в `src/ui/settings-tab.ts` исправлена на «без порта»
  (`logic-team.pro`, порт 993 добавляется автоматически); правка перенесена на `main`,
  рабочее дерево `backend` возвращено к HEAD (см. запись 1.1.10 ниже).
- **Числа по живой БД на 22.12 (read-only SQL):** заявок 806 (completed 750, new 55,
  processing 1); completed без единой серии — 87 (79 с `external_id`, 10 свежих с
  01.09.2026; разбор — этап 2.3 плана), всего без серий 143 (= 87 completed + 55 new +
  1 processing); new старше 30 дней — 19 (созданы 12.11–21.11.2026, без исполнителя);
  без проекта — 7 (id 1537, 1599, 1638, 1650, 1705, 1706, 1707, номера `0-…`);
  с `external_id` — 587; Telegram `failed` — 10 (27–30.11, `ECONNREFUSED` прокси;
  после 30.11 новых failed 0).
- **Бэкапы:** `backup.sh` починен 21.12 — оба способа ложного `Backup OK` закрыты;
  22.12 02:30 `Backup OK (17/17 dbs, off-site copies ok: 2/2)`, verify 05:00
  `restore OK` (806=806).
- **Калибровка (долг п.5 записи 27.10):** `resolveExperimentDate`
  (`lab-service/calibration_curve.go:98-115`) читает только `requests.exp_date`
  (2 из 806) и падает в `time.Now()`, тогда как `values.exp_date` есть у 1849 из 2389
  серий (WP3b), а `protocol_equipment.go` берёт дату по приоритету `values.exp_date` →
  `requests.exp_date` → `created_at`. Расхождение источников даты, не исправлено.
- **Долги методов ГГ/РП (п.3, 4, 7, 8, 9, 11 записи 27.10) — заход 22.12.2026:**
  п.3, 7, 8 и частично 11 закрыты правкой JSONB `methods`; п.4 — правка 196 серий
  и пересчёт 46 заявок **откачены** 22.12 по решению пользователя (данные РП снова
  204 серии с 0/пусто, 43 «Соответствует» + 3 «Не оценивается», поток 12/РП1);
  доменное правило: повреждения без воспламенения не оцениваются при классификации,
  но фиксируются; для классификации учитываются только повреждения, связанные с
  распространением горения по поверхности; п.9 — по решению пользователя канон кПа:
  подпись формы ГГ приведена к кПа, сконвертировано 1243 значения `amb_pres` > 500
  (ГГ 291, ГВ 920, РП 32); п.11 — статические таблицы сверены, пороги совпадают,
  синхронизирован заголовок «Итоговая оценка», граничные неравенства `<`/`≤`
  оставлены как в ГОСТ-цитате. Детали, бэкапы (sha256) и before/after — в разделе
  «Долги методов ГГ и РП — заход 2026-12-22» ниже. П.5, 6, 10 не трогались.

## Долги методов ГГ и РП — заход 2026-12-22

Основание: утверждённый заход «Долги методов РП/ГГ» (п.3, 4, 7, 8, 9, 11 записи
2026-10-27; план `2026-12-22-lims-state-actualization-and-action-plan.md`, этап 2.2)
и решения пользователя 22.12.2026: п.9 — канон кПа; п.4 — сначала исправить данные
и пересчитать затронутые заявки (протоколы не переотправлять), затем **откатить эту
правку** по доменному правилу: «откати изменения по РП, повреждения без воспламенения
не оцениваются при классификации, но фиксируются. Для целей классификации
учитываются только повреждения связанные с распространением горения по поверхности».
Правки — данные `methods` (id 1 ГГ, id 3 РП), `measurement_results`, пересчёт через
штатный HTTP-эндпоинт и его откат; код не менялся, контейнеры не пересоздавались.

**Бэкапы (сервер `/tmp/` и локально `C:\Users\adm\AppData\Local\Temp\opencode\lims\`).**
Исходные строки `methods`: `/tmp/methods_backup_20261222_id1.json` (sha256
`447e733ffe4610eac04b7ee2711df773dd184608ee4bbde95fb424c86b3dddff`), id3 —
`5e3dc4e4b009ea5c9da09e73d3c81cc12d4d679c31f8e4c91333ea0ff19863a5` (локально
`method1-20261222.json`, `method3-20261222.json`). Перед п.9: `p9/method1_before.json`
(sha256 `97ef2b8e68bdef2652ba7aa41c92d1b3b55f8911dd31471aea17e06ec1c57138`),
`p9/measurement_results_before.jsonl` — 1243 строки (sha256
`60e57fccf8d400b2878c9c253c620e1b8bc3f5cacfb583efeec00b5abde7ff4d`),
`p9/requests_amb_pres_before.jsonl` (2 строки, sha256
`b6fab8a21e08d5ff61e66a035d4a5ab9ce8318b41a7d8bfd6ee65ccebf1dbd58`),
`p9/equipment_calibrations_before.jsonl` (1 строка, sha256
`eb1883c7af299a96ede17242eda4c4798452ebd1bf9921ef50c3140909993e1f`) — на сервере
`/tmp/backup_20261222_p9_*.json*`, хэши совпали. Перед п.4: `p4/affected_before.jsonl`
(204 серии, sha256 `8ae51514d23ad5c31190dd72c9c669682f0ad29694aa3fcf91cacd9712c3b05d`),
`p4/measurement_results_before.jsonl` (все строки метода 3 по 46 заявкам, sha256
`e8aa197043f9a89ea456f427e4090b7ed422212c010b8d99bd06c42ed44fd37b`),
`p4/aggregated_results_before.jsonl` (sha256
`00ac13fef076a1a0d089d152f46f671df7a2cadd87fb6cffe9e8cd1cfc8d29a3`),
`p4/requests_before.jsonl` (46 заявок, sha256
`78bf6861220cb6decada3a1b1ef05cb29172a23c4b21ef2c1290149b26454311`) — на сервере
`/tmp/backup_20261222_p4_*.jsonl`, хэши совпали. Read-back: семантическое сравнение
JSON/строк с ожидаемым — совпадение, вне целевых полей изменений нет; `requests` по
46 заявкам не изменились.
**Бэкап «до отката» п.4 (22.12, до восстановления):** локально `p4rollback/` и на
сервере `/tmp/backup_20261222_p4rollback_before_*.json*` с совпавшими sha256:
`method3_now.json` — `f04719681f4e73847b8284b36ed2791ad785a64a7a3a9cbff8560d336757bb27`;
`measurement_results_now.jsonl` — `d3b1e8351800970ff60740d476919d1c3c9ce4e09679c1edb92d937fb4a259bb`;
`aggregated_results_now.jsonl` — `2282c99ca6be44a915e2524e6f605f1053dc3266b4fd5e663d25e2c385360c52`;
`requests_now.jsonl` — `78bf6861220cb6decada3a1b1ef05cb29172a23c4b21ef2c1290149b26454311`;
`audit_4855_5060_now.jsonl` (206 строк) — `07fa22a35ca20df79171e7900c4198bcfc54bd0b206ca53c9e9fe04473e9ea89`.
Перед правкой подписи п.3 (22.12): `/tmp/backup_20261222_p3fix_methods_id3.json`
(локально `p3fix/method3_before.json`) — sha256
`f04719681f4e73847b8284b36ed2791ad785a64a7a3a9cbff8560d336757bb27`.

- **п.3 (РП, исправлено).** В `methods.id=3` `operator_form.fields` у
  `length_of_distraction` label был «Длина распространения пламени, см»; итоговая
  подпись после уточнения пользователя — **«Длина распространения пламени, мм»**
  (единица приведена к `input_parameters.name` «Длина распространения повреждения,
  мм» и кривой; промежуточный вариант «Длина распространения повреждения, мм»
  заменён по прямому указанию пользователя). Расчёты и кривая не менялись.
- **п.4 (РП, правка 196 серий/пересчёт 46 заявок откачены 22.12.2026).** Дословное
  правило пользователя: «откати изменения по РП, повреждения без воспламенения не
  оцениваются при классификации, но фиксируются. Для целей классификации
  учитываются только повреждения связанные с распространением горения по
  поверхности». Исходно 204 из 290 серий РП (`series_num>0`) имели
  `length_of_distraction` = `0` (203) или пусто (1) — 46 заявок (все `completed`,
  45 с успешным письмом), 45 из 66 агрегатных строк с нулевой средней, поток 12/РП1
  (43 «Соответствует», 3 «Не оценивается»). Причина — при `flam_time=0` испытатель
  писал 0 в поле длины, а длину повреждения — текстом в `additional_info`;
  `collapsed_inherit` копировал 0 в следующие серии. Правка (196 серий: 190 «без
  воспламенения Nмм», 4 «без устойчивого горения Nмм», 300 без «мм», пустое 1381 →
  «205»; 8 оставлены) и пересчёт 46 заявок (стало 41 РП2 «Не соответствует» и др.)
  **откачены** восстановлением из бэкапов: 252 строки `measurement_results` метода 3
  (206 серий + 46 стат-строк), 46 строк `aggregated_results`, 46 строк `requests` —
  точное совпадение с бэкапом до правки; удалены 206 записей аудита пересчёта
  (`result_updated`, `who=polishchuk@tn.ru`, `method_id=3`, фактические id
  **4855–5060**; id 4839–4854 оказались чужими записями заявки 1761/метод 2 и не
  тронуты). Проверка после отката: 204 серии РП с 0/пусто, 45 из 66 агрегатов с
  нулевой средней, классификация 43 «Соответствует» + 3 «Не оценивается» (все РП1,
  поток 12), `request_audit_log` — 4853 строки, max id 4854 (по 46 заявкам 629,
  max 4838), `sent_emails`/`request_reports` не тронуты; `methods.id=3` — без
  изменений отката (сохранены подпись п.3 и 32 конвертированных `amb_pres` п.9).
  **Корень дефекта п.4 остаётся:** подставлять длину «без воспламенения» в поле
  классификации нельзя; правильное направление — оформить её как фиксируемый, но не
  оцениваемый показатель, а для классификации учитывать только повреждения,
  связанные с распространением горения по поверхности (сейчас 0 → поток 12 →
  РП1/«Соответствует» этому правилу противоречит). Реализация правила не внедрялась
  — нужны решение по варианту и отдельная задача (предложения — в отчёте захода).
  Протоколы/отправка писем не делались; вопрос перевыпуска 45 протоколов остаётся.
- **п.7 (ГГ, исправлено).** В `methods.id=1` `input_parameters`: `average_comb_length`
  «Степень повреждения по длине, %» → «Средняя длина повреждения, см»;
  `agg_comb_length` «Средняя степень повреждений, %» → «Средняя длина повреждения по
  заявке, см» (обе величины — средние длин в см, формула `avg(comb_length_1..4)`;
  ключи, формулы и пороги 65/85 не менялись).
- **п.8 (ГГ, исправлено).** В `methods.id=1` `operator_form`: подсказка/варианты
  `substrate` — канон «Без основания» (реальные данные: «Без основания» 87 серий,
  «Без подложки» 20); `help_text` = «Без основания, Асбоцементный лист толщиной 10 мм»,
  `suggestions` = [«Без основания», «Асбоцементный лист толщиной 10 мм»,
  «Асбоцементный лист 10 мм»] (частые значения данных). Условие видимости
  `mounting_method`: `logic: "and"`, три условия `substrate != "Без подложки"`,
  `!= "Без основания"`, `!= "Без основание"`; оба клиента (десктоп и мобильный)
  поддерживают массив условий с `logic` — проверено по коду, правка только данных.
  Исторические серии не менялись.
- **п.9 (ГГ/ГВ/РП, давление — канон кПа, конвертировано 22.12.2026).** Решение
  пользователя — единица кПа. В `methods.id=1` `operator_form.fields` у `amb_pres`
  label «Атмосферное давление, мм.рт.ст» → «Атмосферное давление, кПа»; блок
  `presentation` «Условия проведения испытания» уже был «Атмосферное давление,
  кПа.:», других упоминаний мм рт. ст. в методе 1 нет; `input_parameters` метода 1
  `amb_pres` не содержит. Проверены все места хранения системного поля:
  `measurement_results.values.amb_pres` — сконвертированы все значения > 500 во всех
  методах (значения строковые, диапазон 729..760 — мм рт. ст.): всего **1243 строки**
  (метод 1 ГГ — 291, метод 2 ГВ — 920, метод 3 РП — 32), формула × 0.133322,
  округление до 0.1 кПа с отбрасыванием `.0`, тип `string` сохранён; примеры:
  729→97.2, 731→97.5, 745→99.3, 752→100.3, 755→100.7, 757→100.9, 760→101.3.
  `requests.amb_pres` — 2 непустых (99 и 99, кПа) и `equipment_calibrations.amb_pres`
  — 1 (100, кПа) не менялись; значений > 500 не осталось (всего 2258 значений
  `amb_pres`, ≤ 500 у ГГ 469/ГВ 1543/РП 246; единичное 242 у ГГ ≤ 500 не трогали).
  Формулы/классификация `amb_pres` не используют (проверено по JSON всех методов),
  пересчёт не требовался. В методе 2 `input_parameters.amb_pres` уже был подписан
  «Атмосферное давление, кПа», метод 3 без своей подписи.
- **п.11 (ГГ, сверено; синхронизирован один текст).** Статические таблицы в
  `presentation` — блоки «Критерии оценивания» (`blk_1787840768360`) и «Итоговая
  оценка» (`blk_1787642080988`). Числовые пороги таблицы 1 совпадают с
  `classification`: дым 135/235/450, длина 65/85, масса 20/50, время 0/30/300; все
  подгруппы и их плейсхолдеры (`smoke_*`, `damage_degree_*`, `agg_damage_degree_*`,
  `combustion_time_*`, `burning_drops_*`, `*_compliance`, `target_group_compliance`)
  есть в классификации/формуле `min_grade`; примечание про горящие капли соответствует
  ветви `burning_drops`. Расхождение по названию: в «Итоговой оценке» заголовок
  «Средняя степень повреждений по длине, %» (плейсхолдер `agg_comb_length`, а это см)
  заменён на «Средняя длина повреждения, см». Таблица 1 оставлена как ГОСТ-цитата
  (`S_L, %`), не переписана; отмечено расхождение границ: классификация сравнивает
  `< 135` и т. п., ГОСТ-таблица печатает `≤135` (числа те же, на точной границе
  результат различается). Правило: таблицы статические — при смене порогов/подгрупп
  править их вручную вместе с `min_grade`.

## 1.1.10 — подсказка IMAP-сервера без порта (2026-12-22)

Следствие Этапа 0 по IMAP-приёму заявок (см. состояние на 22.12 выше): серверу
нужен хост без порта — `LAB_MAIL_IMAP_SERVER=logic-team.pro`, порт 993 добавляет
код. Поле «IMAP-сервер» в настройках плагина показывало пример
`imap.yandex.ru:993` (с портом).

- `src/ui/settings-tab.ts`: описание — «Например: logic-team.pro. Порт 993
  добавляется автоматически, вводить его не нужно.», плейсхолдер — `logic-team.pro`.
- `src/main.ts`: новость ЦУП под 1.1.10; версия 1.1.10 в `manifest.json` и
  `package.json`, пересобран `main.js`. Сервер (`lab-service`) не менялся.
- Проверено: `npx tsc --noEmit` EXIT=0, `npm run build` OK, новая строка в `main.js`.

**Выложено 2026-12-22** (самораздача, `lims_selfhost.sh sbe-lims`): manifest sha256
`c47fefa3…`, main.js `b42af336…`, styles.css `289f3118…` (стили не менялись с
1.1.2); `registry_file_overrides` обновлён (`uploadedAt` `2026-12-22T10:39:51Z`),
базовый `www/registry.json` и git-копия реестра — 1.1.10 (бэкап
`www/registry.json.bak_release_lims_1.1.10`). `/registry.json` и все три файла по
https совпали с локальной сборкой. Точки выпуска: `main` `0133568`; реестр
`e04cb8a`.

## 1.1.9 — таблицы оборудования и СИ в протоколе (2026-12-10)

Прямой запрос пользователя: «добавить возможность добавлять условия калибровки и
атрибуты оборудования в конфигурацию протокола, в окне выбора атрибутов — отдельная
группа "Оборудование и калибровка"». По приложенному реальному протоколу
(№ 00 ск/и-2026, раздел 5) форма — **две таблицы**: «Список оборудования» и «Список
средств измерения». Макет: `docs/mockups/2026-12-09-equipment-si-tables-mockup.html`,
спека: `docs/superpowers/specs/2026-12-10-lims-equipment-si-protocol-tables-design.md`.

Решения пользователя: только таблицы (инлайн-чипы не добавляем); «Инвентарный номер» —
существующий `equipment.code`; разделение таблиц по `equipment.type` (`main` —
оборудование, `auxiliary` — СИ); «Госреестр №» остаётся в наименовании; в справочник
добавлены `serial_number`, `measurement_range`, `accuracy`.

- Новые `RichNode.type`: `equipment_table`, `si_table`. Колонки — `TableColumn`
  (`kind="sequential"` и `kind="equipment"`), подпись переопределяется `label`.
- Конструктор — `renderEquipmentTableEditor` в `block-editor.ts`; кнопки
  «➕ Таблица оборудования» / «➕ Таблица СИ»; в списке «Добавить колонку» —
  `<optgroup label="Оборудование и калибровка">` с разделами
  «Оборудование: …», «СИ: …», «Калибровка: …» (curve-атрибуты не предлагаются).
  `BlockEditorDeps` получил `calibrationAttrs`, который передаёт `lims-view.ts`.
- Строки строит сервер один раз в `buildProtocol` (`lab-service/protocol_equipment.go`):
  основное оборудование метода (`method_equipment.role='main'`, по коду), `equipment_id`
  серий дополняет список; затем привязанные вспомогательные (`equipment_links`); загрузка
  только если в отфильтрованных блоках есть такая таблица (`blocksNeedEquipment`).
  Калибровка — последняя запись `equipment_calibrations` с `calibrated_at <= дата
  испытания`, с допуском `method_id IS NULL`; дата — последняя `values.exp_date` серии →
  `requests.exp_date` → `requests.created_at` (не `now()`), форматы `YYYY-MM-DD` и `DD.MM.YYYY`.
- `loadSeriesValuesWithSeriesNum` теперь отдаёт `equipment_id`.

Проверено: `go build`/`go vet`/`go test ./...` — чисто; `npx tsc --noEmit` EXIT=0,
`npm run build` OK; `node scripts/check_lab_openapi.mjs` — 90 маршрутов, схема сходится.

**Выложено 2026-12-10**: `lab-service` собран и поднят (`lab_deploy.sh`), миграция
применилась (`serial_number`/`measurement_range`/`accuracy` в `equipment`), health
`{"status":"ok"}`, `/sync/pull` без ключа 401, `/docs/` 200, в бинаре есть
`protocol equipment`/`si_table`. Бэкап оборудования перед миграцией —
`/root/lab_equipment_backup_20261210.dump`. Самораздача: manifest sha256
`09dc916b…`, main.js `c87fd0b7…`, styles.css `289f3118…` (стили не менялись);
`registry_file_overrides` обновлён (`uploadedAt` `2026-12-09T21:30:36Z`),
базовый `www/registry.json` и git-копия реестра — 1.1.9 (бэкап
`www/registry.json.bak_release_lims_1.1.9`). `/registry.json` и все три файла
по https совпали с локальной сборкой. Точки выпуска: `backend` `9ad7283`,
`main` `eab3e1e`; реестр `sbe-apstore-registry` `527ab35`.

## 1.1.8 — подписи методов на доске не теряются (2026-11-25)

**Заход 1** (по правилу ролей — закрыт центральным агентом). Живая жалоба: на
доске «Очередь лаборатории» вместо названия метода показывались «#1», «#2»,
«#3»; после ручной «Синхронизации» названия возвращались.

- **Причина.** `methodName()` (`lims-view.ts`) отдаёт `#<id>`, если метода нет в
  кэше `plugin.methods`. Кэш заполнялся РОВНО ОДИН РАЗ — в `onload` плагина
  (`refreshMethods()` через полный `GET /api/lab/sync/pull`, таймаут 30 с).
  Неудачная попытка писала только `console.warn`, а `LimsView.initShell()` кэш не
  обновлял: перезагружала его лишь кнопка «Синхронизация» (`syncAndRender`).
  Поэтому один неудачный стартовый запрос (ЦУП ещё не отдал токен / сервис
  `sbe-apstore` не опубликован, либо pull не уложился в таймаут на выросшем
  наборе заявок) оставлял `#id` на всю сессию. Это и есть «не забудь про
  ub-mode»-вывод: одно решение (когда грузить методы) стояло в месте, где методы
  не нужны, и без повтора там, где они нужны.
- **Правка.** `initShell()` грузит каталог методов при открытии вида;
  `refreshMethods()` ходит в `GET /api/lab/methods` (только справочник, тот же
  гейт `viewer`), а не в полный pull; вызов из `onload` снят. Из
  `src/services/sync.service.ts` убраны осиротевшие `token()`/`rawRequest()`.
- Проверено: `npx tsc --noEmit` EXIT=0, `npm run build` OK; текст новости
  присутствует в собранном `main.js`.
**Выложено на самораздачу 2026-11-25**: manifest sha256 `d61d8109…`, main.js
`170cc7cf…`, styles.css `289f3118…` (стили не менялись с 1.1.2);
`registry_file_overrides` обновлён (`uploadedAt` `2026-11-25T20:04:25Z`),
`GET /plugins/sbe-lims/manifest.json` и `/registry.json` отдают 1.1.8, все три
файла по https совпали с локальной сборкой. Точки выпуска: `backend`
`e7507a1`, `main` `c8f264a`; реестр `sbe-apstore-registry` `6c92dc6` (бэкап
серверного файла — `www/registry.json.bak_release_lims_1.1.8`). Сервер
(`lab-service`) не менялся.

Операционный казус этой сессии (пустой вызов SSH-ключа с forced command
`deploy` поднял весь стек) записан в корневом `plugins/AGENTS.md` — «Грабли:
служебный SSH-ключ с forced command (2026-11-25)».

## 1.1.7 — тексты настроек и справки под приём только заявок (2026-11-20)

Релиз за бэкендом: `lab-service` (ветка `backend`, коммиты `e4de60d`,
`bb61bba`) опрашивает только `LPITrack` и читает папку с курсора UID;
письма-результаты (`Comb`/`Flam`/`FlamProp`) больше не разбираются
автоматически. Разбор одного письма остался ручным — `fetch-mail`.

- `settings-tab.ts`: раздел называется «Приём **заявок** по email (администратор)»;
  описание тумблера говорит про `LPITrack`; карта методов объясняет, что нужны
  все три ключа (`method1`/`method2`/`method3`) — у легаси-заявок метод берётся
  из `aim_indicator`, без полной карты ГВ/РП уйдут в `unknown method`.
- `lims-view.ts` / `block-editor.ts` / `types/lims.ts`: системные данные больше
  не обещают автозаполнение из письма-результата — их вводит форма испытателя;
  синонимы атрибутов и импорт «из реального письма» помечены как ручной путь
  (архивное письмо / `fetch-mail`).
- `main.ts`: новость ЦУП под 1.1.7 — канал заявок восстановлен, результаты по
  почте больше не принимаются. № версии поднят и в `manifest.json`, и в
  `package.json` (правка байтовая, без BOM и смены переводов строк).

Проверено: `npx tsc --noEmit` EXIT=0, `npm run build` OK; сервер — `go build`/
`vet`/`test` в `golang:1.24-alpine`, `check_lab_openapi.mjs` — 90 маршрутов.
**Выложено на самораздачу 2026-11-20**: manifest sha256 `c8055811…`,
main.js `77be3ae1…`, styles.css `289f3118…`; `registry_file_overrides` обновлён,
`GET /plugins/sbe-lims/manifest.json` отдаёт 1.1.7.

## 1.1.6 — журнал Telegram: «заменено повторным закрытием» (2026-11-06)

Follow-up to 1.1.5 on the live case (request 504-ГГ). The message arrives now, but
the journal in the request card showed the previous closure's row as «в очереди».

- The row is `superseded` — the closure it belongs to really was delivered, and its
  message was replaced by the message about the later closure. The plugin mapped
  only `sent`/`failed` and sent everything else to «в очереди», so an archived row
  looked like a stuck one.
- `statusLabel` in `lims-view.ts` now says «отправлено (заменено повторным
  закрытием)». `superseded` is an archived state, never a queue state — only
  `pending` means "waiting".

## 1.1.5 — Telegram-уведомление о повторном закрытии заявки (2026-11-06)

Live complaint: a request is closed, the Telegram channel gets «✅ Выполнена»; the
request is sent back for rework and closed again — **the second message never comes**.

- **Root cause (server, `lab-service/telegram_notify.go`).** The trigger fired both
  times (`handleSetRequestStatus` / `handleKanbanMove` / `refresh` paths all call
  `triggerTelegramCompleted` only on a real `→ completed` transition), but the
  enqueue was swallowed by the outbox dedup: partial unique index
  `uq_tg_outbox_dest (request_id, event, chat_id, thread_id) WHERE status <> 'failed'`
  plus `ON CONFLICT DO NOTHING`. The first `completed` row stays `sent` forever, so
  the second insert affected zero rows — silently, with no log line.
- **Fix.** New `supersedePreviousCompleted` runs before every `completed` insert:
  already **sent** rows for the same destination become `status='superseded'`
  (they stay in the request's journal, they already reached the channel) and leave
  the partial index, so the dedup now only collapses repeats *within one closure*.
  The decision is the pure function `completedRedeliverEvent(event)` — redelivery is
  enabled for `completed` only: «Создана» happens once per request and stays
  deduplicated forever. An error in the supersede step now logs and skips the
  channel (before, the silent zero-row insert was the whole failure).
- `enqueued` is now derived from `RowsAffected() > 0`, not from "the query did not
  fail" — no pointless worker nudge on a zero-row insert.
- **Why this stayed invisible for a month.** Exactly **seven** requests were closed
  more than once (`1657` three times, `1518/1519/1385/1535/1656/1522` twice), all
  before the fix, and each has exactly **one** `completed` outbox row — the second
  rows were never inserted, so nothing in the journal hinted at a problem. `1657`
  was reopened and closed three times on 2026-11-06 alone (06:36→09:06,
  09:17:46→09:17:52) and still shows one row.
- `1656`/`1657` belong to project `24` (`PVC SAMPLES`), whose own rule covers
  `completed` into `(chat -1002668536527, thread 10)` — so the missing message is
  indeed the dedup, not a rule mismatch. Anything enqueued after the deploy sends
  normally.
- Tests: `TestCompletedRedeliverEventOnlyForCompleted` (completed yes, created and
  unknown no). `go vet`, `go test ./...`, `gofmt -l` — clean.
- **Deployed 2026-11-06 12:26 MSK**: source tar (`lab-service`, `git archive` of
  `backend` + the two edited files) → `/opt/mailers`, backup `lab-service.bak-lab-20261106`,
  `md5sum` of `telegram_notify.go` matched on both sides
  (`b8245424d566924a401734744a8922df`), `docker compose build lab` OK,
  `up -d --force-recreate --no-deps lab`, `CREATED 09:26:57Z`, health `{"status":"ok"}`,
  `sync/pull` without a key `401`, marker strings `superseded` /
  `completedRedeliverEvent` present in the binary, bridge
  `http://portal-embed:3000/internal/telegram/send` answers `403` to a bad secret
  (reachable, not 404). Live closure after the fix not yet observed.
- Plugin version 1.1.4 → **1.1.5** only because the ЦУП news text changed (the
  `announceUpdate` call is version-gated); the TS logic itself is untouched.
  `tsc --noEmit` EXIT=0, `npm run build` OK, the news string is present in `main.js`
  in its escaped (`\uXXXX`) form.

## Статус

Дорожная карта MVP (WP1–WP9) закрыта 2026-08-29: весь план
`docs/superpowers/plans/2026-08-27-mvp-roadmap-plan.md` выполнен, версия при
завершении поднята сразу до **1.0.0**. Снимок статуса на 2026-08-28 и вся история
работ по версиям (с 2026-08-18) — в [архиве плагина](agents_arhiv.md). Текущие
номера версий и правила синхронизации — в корневом `plugins/AGENTS.md`.

## Найденное при разборе настроек методов ГВ и РП (2026-10-27) — к исполнению

Разбор делался для передачи настроек методов другому разработчику. Полное описание
алгоритмов ГГ / ГВ / РП (формулы, границы классификации, формы, протокол) и снимок
базы `lab` на 2026-10-27 лежат **вне проекта**: `C:\Obsidian\mailers\lab_db_dump\`
(`lab-2026-10-27.dump`, `methods-2026-10-27.tsv`, `methods_json/*.json`,
`ОПИСАНИЕ-метод-ГГ.md`, `ОПИСАНИЕ-методы-ГВ-и-РП.md`). Ниже — что по итогам
найдено и требует правок. **Правки согласованы; п.3, 7, 8 закрыты 22.12.2026,
п.4 разобран, п.9/11 — статусы в разделе «Долги методов ГГ и РП — заход 2026-12-22».**

1. ~~**Бэкап базы `lab` фактически отсутствует (самое срочное).**~~ —
   **закрыто: инфраструктура и restore rehearsal — 2026-10-29, `backup.sh` починен
   21.12** (на 22.12: `Backup OK (17/17 dbs, off-site copies ok: 2/2)`, verify
   `restore OK`, 806=806).
   Before 2026-10-29: the host backup script dumped **only** `mailers`, `lab` was not in
   the script; the S3 push had been failing since late August (`s3.firstvds.ru` did not
   resolve, and the `rclone.conf` key pair got `403 AccessDenied` on `firsts3.ru`); no
   `Backup OK` line in `/var/log/mailers_backup.log`. The only `lab` snapshot was
   `lab-2026-10-27.dump`.
   - **Done 2026-10-29, working hours, without stopping or restarting any container**
     (`pg_dump` does not pause a service): backups run from the host script (`backup.sh`)
     (host file, never in git; old copy — `backup.sh.bak-20261029`), `rclone.conf` rewritten
     to `https://firsts3.ru` with the application storage keys from the stack environment file
     (old copy — `rclone.conf.bak-20261029`).
   - Script shape: a `container|db` table (12 entries — `mailers`, `lab`, `auth`,
     `documents`, `offers`, `ekn`, `contacts`, `agent`, `photo`, `kb`, `presentations`,
     `llm`), `pg_dump -Fc` (no gzip pipe: the exit code is no longer lost), a
     `pg_restore -l` integrity gate plus a 1 KB floor (below it a dump is rejected; the
     `presentations` database is legitimately 3.2 KB — one table, 11 rows), an honest
     `Backup OK (12/12 dbs, off-site copies ok: 2/2)` / `Backup FAILED ...` line with a
     non-zero exit, rotation that always runs, and a single-instance lock.
   - Two destinations on the same keys: `mailers-backup` and the new `mailers-backup2`.
     Cron stays `30 2 * * *`, now wrapped in `flock -n /var/lock/mailers_backup.cron`.
   - Manual full run 2026-10-29 09:27: 12/12 dumps passed the gate, 2/2 copies landed,
     both buckets match the local set byte for byte; `lab.dump` = 188 945 776 B, disk 71 %
     used (23 GB free).
   - **Restore rehearsal done 2026-10-29 (evening):** `backup-verify.sh` restores the
     newest `lab.dump` into a throwaway database on the same container, compares
     `SELECT count(*) FROM requests`, and drops the scratch database via `trap`. First run:
     `restored lab: 691 requests, live: 699, 15s`, `restore OK`. It runs on its own cron at
     `0 5 * * *`. The script also passes a negative test — a truncated dump is rejected with
     `verify FAILED: pg_restore rejected the dump` and leaves no scratch database behind.
   - **`email_ingest_pending_results` cleaned 2026-10-29** (item 2), only after the
     rehearsal was green: all 172 rows exported to `pending_results_archive.jsonl`
     (metadata) and `pending_results_archive.attachments.jsonl` (247 MB), uploaded to both
     buckets, then deleted and `VACUUM FULL`-ed. Database 273 MB → 24 MB, table 16 KB.
     A dump taken after the cleanup restores 699 = 699.
   - **Root cause fixed and deployed 2026-10-29** (item 2 source, `lab-service`, branch
     `backend`, commit `fdca239`): one row per `external_id` (unique index +
     `ON CONFLICT DO UPDATE`), age-based archival to
     `email_ingest_pending_results_archive` after `pendingResultMaxAge` (30 days), pure
     `pendingRowDecision(age)` covered by a test, and a migration that collapses existing
     duplicates **before** creating the unique index. Plugin version stays 1.1.4 — no TS
     changed. Deployed by rebuilding the `lab` container; health `ok`, migration applied
     (both `email_ingest_pending_results_pkey` and `uq_email_ingest_pending_external`
     present), backup and restore rehearsal re-run afterwards and green.
   - **Code review of the shipped script, 2026-10-29 (read-only, nothing fixed on the spot).**
     Ten findings, table and the evening batch in the plan, section
     "Review of the shipped `backup.sh`". Two of them can still yield a false `Backup OK`:
     (a) `docker exec printenv` / `pg_dump` run outside a `set +e` window, so a failing
     `docker exec` kills the script through `set -e` with no `Backup FAILED` line and no
     rotation; (b) push success is judged by the number of objects, not by their size, so a
     truncated copy under a correct name passes. Also: hardcoded container names with no
     cross-check against `docker compose ps`, a rotation line logged even when nothing was
     deleted, a `-name '20*'` local sweep wider than the date folders, two different locks
     (script plus cron) and the destination list duplicated across push and rotation.
     `shellcheck` is available neither locally nor on the host, and `crapper`/`dryer` do not
     parse bash — the review is a manual reading, not a tool run.
   - **2026-12-21 — `backup.sh` починен:** оба способа ложного `Backup OK` из ревью
     выше закрыты (ошибки `docker exec`/`pg_dump` ловятся и дают `Backup FAILED`,
     успех push проверяется по размеру копий, а не только по числу объектов);
     22.12 02:30 `Backup OK (17/17 dbs, off-site copies ok: 2/2)`, verify 05:00
     `restore OK` (806=806).
2. **`email_ingest_pending_results` раздулась до 250 МБ из ~266 МБ всей базы**
   (172 строки, все — с фото в base64, до 6,7 МБ на строку; 236 МБ в
   `attachments`). Причины: (а) повторы — 55 уникальных `external_id` из 172 строк;
   (б) `attempts` у них **34 800+** при `pendingResultMaxAttempts = 20`
   (`email_ingest.go`) — по коду после порога строка не удаляется, а воркер
   продолжает крутить её каждые ~2 мин уже полтора месяца; (в) ни у одного
   `external_id` нет пары в `requests.external_id` (0 из 172) — данные протухли в
   августе. Правка: прекращать повтор (удалять или уводить в архив) по возрасту/
   попыткам; разово вычистить накопленное — **только после починки бэкапа п. 1**.
3. **Метод РП: в форме испытателя длина подписана «см», а в БД и в калибровочной
   кривой — миллиметры** (`operator_form.fields`, label у `length_of_distraction`;
   в `input_parameters` аккуратно написано «мм»). Если введут 20 (см), сервер
   посчитает 20 мм.
   **Статус 22.12.2026: исправлено** — итоговая подпись «Длина распространения пламени, мм».
4. **Метод РП: длина повреждения пишется текстом в `additional_info`, а в
   `length_of_distraction` стоит 0** — так в 138 из 220 серий (сентябрь—октябрь
   2026). Следствие: почти все заявки РП этого периода дают
   `average_damage_length = 0` → `agg_flam_flow_density = 12` (значение кривой в
   x = 0) → `РП1` и «Соответствует» независимо от реального результата. Старые
   заявки 2025 г. (100–240 в поле) считаются нормально. Правка: разобраться, откуда
   идёт такое заполнение (форма/разбор письма), после исправления — пересчёт
   затронутых заявок.
   **Статус 22.12.2026: правка 196 серий/пересчёт 46 заявок откачены** по решению
   пользователя; правило: повреждения без воспламенения не оцениваются при
   классификации, но фиксируются; для классификации учитываются только повреждения,
   связанные с распространением горения по поверхности; детали — в разделе «Долги
   методов ГГ и РП — заход 2026-12-22».
5. **Выбор калибровки РП зависит от `requests.exp_date`, который почти нигде не
   заполнен**: у ГВ пусто 209 из 209, у РП — 1 из 71 (и та в формате `07.08.2026`,
   который сервер не разбирает — ждёт `YYYY-MM-DD`). Пока калибровка одна
   (28.08.2026) это безвредно, но вторая калибровка начнёт применяться и к старым
   испытаниям при пересчёте. Правка: заполнять дату испытания на заявке в
   `YYYY-MM-DD` (или передавать дату серии).
   **Уточнение 22.12.2026 (по коду):** `resolveExperimentDate`
   (`calibration_curve.go:98-115`) читает только `requests.exp_date` (заполнен у
   2 из 806 заявок) и при пустом/неформате падает в `time.Now()`; при этом
   `values.exp_date` есть у 1849 из 2389 серий (WP3b), а `protocol_equipment.go`
   берёт дату по приоритету `values.exp_date` → `requests.exp_date` →
   `created_at`. Это расхождение источников даты, а не только незаполненное поле.
6. **Метод ГГ: пустая итоговая группа горючести при непустом остальном расчёте.**
   Заявка 1443 (28.09.2026): в единственной серии `temp_of_smog = ""` (каналы
   `tp1…tp4_smog` тоже пустые, `smoke_temp_curve` нет). Цепочка
   `avg(temp_of_smog)` → подгруппа по дыму → `min_grade(...)` рвётся на первом
   звене: `avg_temp_of_smog` не считается, `smoke_temp_combustibility_group` нет,
   `combustibility_group` нет, `target_group_compliance` нет — в протоколе пусто
   в группе и в заключении, остальные подгруппы и их соответствия на месте. В
   логах ГГ за 30 дней 25 пропусков `combustibility_group` и 6 —
   `avg_temp_of_smog` (затронуто 6 заявок). Правка: не давать сохранять серию без
   температуры (или считать `temp_of_smog` из `smoke_temp_curve`, если прибор её
   прислал — такой формулы СЕЙЧАС НЕТ), после — пересчёт заявок.
7. **Метод ГГ: `average_comb_length` назван «Степень повреждения по длине, %», а
   фактически это среднее четырёх длин В САНТИМЕТРАХ** (формула
   `avg(comb_length_1..4)`, пороги классификации 65/85 — тоже в см, расчёт верный).
   Название вводит в заблуждение и уходит в протокол — поправить `input_parameters.name`.
   **Статус 22.12.2026: исправлено** — «Средняя длина повреждения, см» (и `agg_comb_length`
   — «Средняя длина повреждения по заявке, см»).
8. **Метод ГГ: подложка «Без подложки» (подсказка формы) против «Без основания»
   (реальные данные).** Условие видимости поля «Способ крепления» —
   `substrate != "Без подложки"`; при значении «Без основание/Без основания» поле
   ошибочно показывается. Правка: добавить вариант в подсказки и в условие либо
   ограничить ввод.
   **Статус 22.12.2026: исправлено** — канон «Без основания» в подсказках, условие
   скрытия `mounting_method` расширено на «Без подложки»/«Без основания»/«Без основание».
9. **Метод ГГ: единицы давления расходятся** — в форме «мм рт. ст.», в блоке
   протокола «кПа»; в данных и 101 (кПа), и 745/755/757 (мм рт. ст.). Выбрать одну
   единицу, привести форму, протокол и данные.
   **Статус 22.12.2026: решено и выполнено — канон кПа:** подпись формы ГГ → кПа,
   сконвертировано 1243 значения `amb_pres` > 500 (ГГ 291, ГВ 920, РП 32); детали —
   в разделе «Долги методов ГГ и РП — заход 2026-12-22».
10. **Метод ГГ: подгруппы сравниваются с ОБЩЕЙ целевой группой, а не с целью по
    своему параметру.** Одно правило классификации пишет 6 выходов (итог + пять
    подгрупп) по схеме `>= цели`; в модели нет отдельной цели на параметр, поэтому
    «по длине — не соответствует» означает «подгруппа по длине ниже ОБЩЕЙ цели», а
    не «ниже колонки таблицы ГОСТа для своей подгруппы». Менять — только по
    решению заказчика (нужна новая модель цели).
11. **Метод ГГ: таблицы «Критерии оценивания» и «Итоговая оценка» в протоколе —
    статические, введены вручную.** При правке порогов классификации их надо
    править отдельно, иначе в протоколе останется старый ГОСТовский текст с
    прежними числами. Там же живут все плейсхолдеры подгрупп: добавили/убрали
    подгруппу — правьте и формулу `min_grade`, и эти две таблицы.
   **Статус 22.12.2026: сверено; заголовок «Итоговая оценка» по длине синхронизирован**
   («Средняя длина повреждения, см»); пороги/подгруппы совпадают, границы `<`/`≤` и
   ГОСТ-цитата таблицы 1 — см. раздел «Долги методов ГГ и РП — заход 2026-12-22».
12. **Метод ГГ: `fill_method` у агрегированных показателей стоит `manual` при
    заданной `aggregation`** (`avg_temp_of_smog`, `average_mass_loss`,
    `agg_comb_length`, `agg_burning_drops`, `average_combustion_time`). Это не
    ошибка — значения пишет формула, которую сервер строит из `aggregation`;
    менять на `calculated` не нужно (иначе формула не построится).

## Статистика ошибок и отступлений

- Нарушений правил нет: 0 `any`, 0 `fetch` (только `requestUrl`), 0 инлайн-стилей,
  `window.setTimeout` корректен (в `Promise.race` с очисткой в `finally`),
  все `catch(e: unknown)` + `errorMessage()`.
- `npx tsc --noEmit` EXIT=0, `npm run build` OK (без предупреждений).
- Замечание: `main.ts` использует `JSON.parse(res.text)` в `catch` — нотификация не показывается
  (только `console.warn`), без деградации; результаты из pull загружаются без правок.
