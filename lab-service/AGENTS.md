# AGENTS.md — lab-service (Заявки на испытания)

Go-сервис «Заявки на испытания» для SBE-плагина sbe-requests. Контейнер `lab`,
БД `lab` (postgres `lab-db`), авторизация — JWT HS256 (общий `JWT_SECRET` с auth-service)
+ роли из `lab_permissions`. Универсальный для лабораторий (потребители: sbe-requests,
sbe-lims, sbe-ekn). Файлы заявок — в S3 (бакет `sbe-doc`) через rclone CLI.
Деплой: каталог `lab-service/` в каталоге стека на сервере.

## Назначение (текущее)

- Справочники: `labs` / `methods` (метод привязан к лаборатории `lab_id`) / `objects`
  (характеристики JSONB). Создание: labs/methods — admin, objects — editor+.
- Проекты: дерево `projects.parent_id` (произвольная вложенность), `code` UNIQUE
  (ИД проекта вводит пользователь), `is_ekn` (проект-ЕКН для серийной продукции).
- Заявки: `requests` (статус new/processing/completed, `owner_email`, `group_id`).
  Видимость: owner ИЛИ участник группы заявки; admin — все.
- Нумерация (см. дизайн-спеку §9): сервер присваивает глобальный по году NNN
  (`request_seq`), одна заявка = один NNN, каждый метод заявки получает два номера
  (`request_methods.customer_number` / `.lab_number`):
  - заказчику: `{projectID}-{NNN}/{yyyy}-{labID}-{methodID}`;
  - лаборатории: `{NNN}/{yyyy}-{methodID}`.
  NNN — простое значение сквозного счётчика по году (1, 2, 3, ...), без ширины/ведущих
  нулей; часть `{NNN}/{yyyy}` не зависит от проекта (единая сквозная нумерация по году).
  projectID = `projects.code` (вне проекта — `0`; пользовательский проект приоритетнее ЕКН).
  labID/methodID = `labs.code`/`methods.code`.
  Номера резервируются при создании/добавлении метода. **Пересчитывается ровно
  один случай (2026-09-21): смена проекта у заявки** — тогда `customer_number`
  пересобирается под новый код проекта (`rebuildCustomerNumber`, зовётся из
  `handleUpdateRequest` и `pushUpdate`). `lab_number` не меняется никогда:
  кода проекта в нём нет.
- Группы: `groups` + `group_members` (роль viewer/editor в группе). Владелец группы —
  создатель; управление участниками — владелец или admin.
- Синхронизация: `GET /api/lab/sync/pull` — полный слепок (фильтр по видимости на сервере);
  `POST /api/lab/sync/push` — только заявки (upsert, LWW по `updated_at`; `id=0` + `client_id` —
  создание, в ответе `created:[{client_id,request}]` с полной заявкой и номерами).
- Права: `lab_permissions(app, email, role)` + `lab_common_access(app, level)`.
  Роли: viewer(1) < editor(2) < admin(3).

## ЛИМС (расширение 2026-08-18, задеплоено)

Подсистема лаборатории: результаты испытаний (серии), испытатели, оборудование, привязка
сотрудников к лабораториям (`lab_members`), конфиги методов (formulas/classification/
chart_configs/input_parameters), расширенный ЖЦ заявки (received/processing), графики PNG,
протокол (HTML+docx), дашборд. Дизайн/план:
`docs/superpowers/specs/2026-08-18-sbe-lims-design.md` +
`docs/superpowers/plans/2026-08-18-sbe-lims-plan.md`.

- **Роуты** Go-сервиса с 2026-08-18 регистрируются **с префиксом `/api/lab/*` внутри сервиса**
  (раньше были голые пути `/health`, `/requests`...). Снаружи через Caddy (`handle` не режет
  префикс) API тот же: `https://epyur.fvds.ru/api/lab/...`. **Внутренняя проверка**:
  `docker compose exec lab wget -qO- http://localhost:3000/api/lab/health` (не `/health`!).
- **Роли**: существующие viewer/editor/admin + `lab_members.role` (lab_operator/lab_admin) —
  лабораторный скоуп заявок (видимость по сотруднику лаборатории). Ввод результатов — editor+
  (сервер валидирует принадлежность к лаборатории по `lab_members`).
- **DSL формул**: безопасный интерпретатор в `dsl.go` (арифметика, сравнения, if/else,
  агрегации avg/min/max/sum/count/median/std) — без exec/eval. Классификация (`classification.go`
  внутри dsl.go/results.go) + авто-статистика (стат-строка `is_statistical_row=true`,
  `calculation_type='auto_statistics'`) — генерируются при сохранении серии.
- **Графики**: `GET /requests/{id}/chart/{cfg_id}` → PNG (по `methods.chart_configs`).
- **Протокол/выписка/короткий вид** (2026-08-23, блоки rich-text заменили секции от
  2026-08-22): `POST /requests/{id}/protocol?template=ui|excerpt|protocol&format=html|full`
  → `{html, docx_base64}` (`template` по умолчанию `protocol`; `format=html` — не
  строить DOCX, для карточки результатов/предпросмотра). `methods.presentation`
  теперь `{blocks:[...]}` — блоки форматированного текста (абзацы/заголовки/списки/
  таблицы) с плейсхолдер-чипами вместо секций полей (см. История ниже,
  `parseMethodPresentation`). Отдельный JSON-эндпоинт `GET .../short-view` удалён —
  клиенты вставляют HTML из `protocol?template=ui&format=html`.

## Страница со списком ручек (Swagger, 2026-09-21)

`GET /api/lab/docs/` — Swagger UI, `GET /api/lab/openapi.yaml` — схема. Обе
открыты без ключа: данных в них нет, только описание ручек.

- Дистрибутив UI и схема вшиты в бинарь (`static.go`, `//go:embed`), без CDN —
  сервис обязан работать без внешней сети. Лицензия Apache-2.0.
- **Пути обязательно внутри `/api/lab/`**: Caddy проксирует сервису только этот
  префикс, корневой `/docs/` снаружи не откроется. Образец, с которого это
  снято, отдаёт UI по корневому пути — скопировать его как есть было бы
  граблями.
- `Dockerfile` копирует в контекст перечисленные пути, поэтому там нужна строка
  `COPY static ./static`; без неё сборка падает на `pattern static/...: no
  matching files found`.
- **Схема правится в том же коммите, что и ручка.** Расхождение ловит
  `scripts/check_lab_openapi.mjs`: берёт маршруты из `main.go`, сверяет с
  путями и методами схемы в обе стороны (ручка без описания и описание без
  ручки одинаково плохи), плюс структурная проверка файла. Запуск —
  `node scripts/check_lab_openapi.mjs` из папки плагинов.
- Где тело ответа описано свободным `object` — форма намеренно не
  зафиксирована: её задаёт конфигурация метода испытаний. Выдумывать точный вид
  хуже, чем честно сказать, что он переменный.

## Endpoints (`/api/lab/*`, внутри сервиса — те же пути)

| Метод | Путь | Роль |
|---|---|---|
| GET | `/health` | — |
| GET | `/labs`, `/methods`, `/objects` | viewer |
| POST/PATCH | `/labs`, `/labs/{id}` | superadmin (внешняя лаба требует `parent_lab_id` — внутренней) |
| POST | `/methods` | admin, ИЛИ lab_admin ВСЕХ запрошенных `lab_ids` (2026-08-24, делегированные полномочия — `requireLabAdminOfAll`) |
| POST/PATCH | `/objects`, `/objects/{id}` | editor (PATCH — 2026-08-24, characteristics заменяются целиком) |
| GET | `/projects` | viewer |
| POST | `/projects` | editor |
| PATCH | `/projects/{id}` | editor+/владелец |
| GET | `/requests` | viewer (видимость) |
| POST | `/requests` | editor |
| GET | `/requests/{id}` | viewer (видимость) |
| PATCH | `/requests/{id}` | editor+/владелец (смена `project_id` пересобирает `customer_number` — 2026-09-21) |
| POST | `/requests/{id}/status` | владелец заявки ИЛИ `requireLabAccess` (lab_operator/lab_admin/app-admin+ этой лабы) — 2026-08-26, закрыт известный пробел (см. История), раньше проверялась только видимость |
| POST | `/requests/{id}/kanban-move` | editor (2026-08-24, Kanban-доска sbe-lims: `{status?, assigned_to?}`, `canApplyKanbanMove` — admin+ свободно; lab_operator/lab_admin этой лабы — своя карточка между received/processing/completed, либо самозабор `new`→`received` СЕБЕ) |
| GET | `/groups` | viewer (мои + где участник) |
| POST | `/groups` | editor |
| POST | `/groups/{id}/members` | владелец/admin |
| DELETE | `/groups/{id}/members/{email}` | владелец/admin |
| GET | `/sync/pull` | viewer |
| POST | `/sync/push` | editor |
| POST | `/file` | editor |
| GET | `/file?key=` | viewer |
| GET | `/permissions/me` | viewer |
| GET/POST | `/permissions` | admin |
| GET/POST | `/common-access` | admin |
| GET/POST | `/requests/{id}/results` | lab_operator+ / editor+ |
| GET | `/requests/{id}/results/aggregated` | viewer |
| POST | `/requests/{id}/results/{series}/calculate` | lab_operator+ (пересчёт DSL) |
| GET/POST | `/inventors` | viewer / editor+ |
| PATCH/DELETE | `/inventors/{id}` | editor+ |
| GET/POST | `/equipment` | viewer / editor+ |
| PATCH/DELETE | `/equipment/{id}` | editor+ (2026-08-26 — расширено: эксплуатация/поверка/калибровка, см. История) |
| POST | `/equipment/{id}/scan?kind=verification_cert\|verification_act` | editor+ (2026-08-26, multipart-файл → `*_file_key`/`*_file_url`) |
| GET/POST | `/equipment/{id}/calibrations` | viewer / editor+ (2026-08-26, POST — multipart, пересчитывает `last_calibration`/`next_calibration`) |
| GET/POST/DELETE | `/equipment/{id}/methods` | viewer / editor+ (2026-08-26, роль main/auxiliary на связи) |
| GET/POST/DELETE | `/equipment/{id}/documents` | viewer / editor+ (2026-08-26, документация — список файлов, `files.purpose='equipment_doc'`) |
| GET | `/lab-members` | admin (без `?lab_id=`) / любой участник лабы (с `?lab_id=`, 2026-08-24) |
| POST | `/lab-members` | admin, ИЛИ lab_admin ИМЕННО этой лабы (2026-08-24, `requireLabAdminOf` — любая роль сотрудника своей лабы, включая назначение другого lab_admin) |
| DELETE | `/lab-members/{lab_id}/{email}` | admin, ИЛИ lab_admin ИМЕННО этой лабы (2026-08-24) |
| PATCH | `/methods/{id}` | admin, ИЛИ lab_admin ХОТЯ БЫ ОДНОЙ из ТЕКУЩИХ лаб метода (2026-08-24, `requireLabAdminOfAny`; при смене `lab_ids` — lab_admin ВСЕХ новых лаб, `requireLabAdminOfAll`) (formulas/classification/chart_configs/input_parameters/presentation/operator_form/lab_ids/description/calibration_attributes/calibration_operator_form, 2026-08-26) |
| GET | `/equipment-links` | viewer (2026-08-26, вся таблица `equipment_links` одним запросом) |
| POST/DELETE | `/equipment/{id}/auxiliaries` | editor+ (2026-08-26, `{id}` становится ОСНОВНЫМ для `auxiliary_equipment_id` — many-to-many, независимо от `method_equipment.role`) |
| DELETE | `/methods/{id}` | admin, ИЛИ lab_admin хотя бы одной из лаб метода (2026-08-24, `requireLabAdminOfAny`) |
| GET | `/requests/{id}/chart/{cfg_id}` | viewer |
| POST | `/requests/{id}/protocol?template=&format=` | editor+ |
| GET | `/requests/{id}/export.xlsx` | editor (2026-08-24, серии + агрегаты/статистика, `excelize`) |
| GET | `/dashboard?period=` | viewer |
| POST | `/instrument-buffer` | editor (2026-08-28, буфер данных приборов — не привязан к заявке/лабе, см. История) |

## Таблицы оборудования и СИ в протоколе (2026-12-10, выложено)

По запросу пользователя и реальному протоколу (№ 00 ск/и-2026, раздел 5) в протокол
добавлены две таблицы: «Список оборудования» и «Список средств измерения». Спека —
`sbe-lims/docs/superpowers/specs/2026-12-10-lims-equipment-si-protocol-tables-design.md`.

- `main.go`: `equipment` += `serial_number`, `measurement_range`, `accuracy`
  (идемпотентные `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`).
- `lims_refs.go`: поля в `Equipment`, `equipmentColumnsSQL`, create/update.
- `results.go`: `seriesValuesRow` += `EquipmentID`, `loadSeriesValuesWithSeriesNum`
  читает `COALESCE(equipment_id, 0)`; комментарии `RichNode.Type`/`TableColumn.Kind`.
- Новый `protocol_equipment.go`: `equipmentRow`, каталог полей, `methodMainEquipment`
  (привязка `method_equipment.role='main'` + `equipment_id` серий),
  `auxiliaryByMain`, `loadEffectiveCalibration`, `equipmentRowValues`,
  `renderEquipmentTableHTML/Docx`. Строки собираются ОДИН РАЗ в `buildProtocol`
  (не в `resolvePlaceholder` — иначе N+1), и только если в блоках есть
  `equipment_table`/`si_table` (`blocksNeedEquipment`).
- Калибровка: последняя запись `equipment_calibrations` для
  `(equipment_id, method_id)` с `calibrated_at <= дата`; порядок
  `(method_id = $2) DESC, calibrated_at DESC, id DESC`, допускается
  `method_id IS NULL` — как в `calibration_curve.go`, иначе протокол и формула
  берут разные записи. Дата — последняя `values.exp_date` серии →
  `requests.exp_date` → `requests.created_at`; поддерживаются `YYYY-MM-DD` и `DD.MM.YYYY`.
- `protocol.go`: `placeholderCtx` += `equipmentRows`/`siRows`/`calibrationLabels`;
  ветки `equipment_table`/`si_table` в HTML и DOCX (DOCX с обязательным `w:tblGrid`).
- `static/openapi.yaml`: схема `Equipment` приведена к реальным полям, добавлены
  новые. Новых маршрутов нет.
- Тесты: `protocol_equipment_test.go` — форматы дат, отбор curve-атрибутов,
  строки оборудования/СИ, подписи колонок, HTML/DOCX, пустая таблица,
  `blocksNeedEquipment`, приоритет даты.

Проверено: `gofmt`, `go build`, `go vet`, `go test ./...` — чисто;
`check_lab_openapi.mjs` — 90 маршрутов. **Задеплоено 2026-12-10**
(`lab_deploy.sh`): контейнер `lab` пересобран и поднят, health `{"status":"ok"}`,
миграция применилась (три новые колонки `equipment` подтверждены `\d equipment`),
`/sync/pull` без ключа 401, `/docs/` 200, схема отдаётся, в бинаре есть
`protocol equipment`/`si_table`. Перед миграцией — `pg_dump -t equipment` в
`/root/lab_equipment_backup_20261210.dump`. Откат — `lab-service.bak` рядом.

## Полный сброс тестовых данных (2026-08-2x)

По явному запросу пользователя: вся БД `lab` обнулена (все 22 таблицы —
`TRUNCATE ... RESTART IDENTITY CASCADE`), включая справочники (`labs`/`methods`/
`method_labs`/`inventors`/`equipment`) — весь текущий набор считался тестовыми
заглушками (в т.ч. известный баг конфига `GG-M1` про `comb_length`/
`Comb_lenth_1..4` — снят вместе с методом). Дальше наполнение — реальными
определениями лабораторий/методов вручную.
- Бэкап перед сбросом: `/root/lab_backup_before_wipe_20260821_100030.sql` (pg_dump,
  на VDS, не в git — сервер не версионируется).
- После `TRUNCATE` — `docker compose restart lab` (без `--build`, код не менялся):
  `seedOwner()` переисполнился при старте, владелец (`LAB_OWNER_EMAIL=polishchuk@tn.ru`)
  — единственная оставшаяся строка, `role=superadmin`. Все остальные таблицы — 0 строк,
  все SERIAL-счётчики (id, `request_seq`) — с начала.
- Проверено: health ok, `lab_permissions` = 1 строка (владелец), `requests`/`labs`/
  `methods` = 0.

## PATCH /methods/{id}: добавлено description (2026-08-19)

По жалобе пользователя (sbe-lims): справочник методов в sbe-requests показывает
колонку «Описание», но в sbe-lims не было способа её заполнить/поменять — сервер
уже принимал `description` при создании (`POST /methods`), но `PATCH /methods/{id}`
его не поддерживал вовсе. `lims_refs.go handleUpdateMethodConfig`: добавлено
`Description *string` в тело запроса, `UPDATE methods SET ... description =
COALESCE($6, description), ...` (не перетирает, если поле не передано — как и
остальные необязательные поля этого хендлера). Задеплоено на VDS
(`docker compose up -d --build lab`, собралось с первого раза, health ok).

## Метод → несколько лабораторий (2026-08-19)

По явному требованию пользователя (после введения parent_lab_id, см. ниже): метод
может принадлежать **нескольким** лабораториям — старая единичная `methods.lab_id`
упразднена (колонка НЕ удалена из БД — тот же принцип, что `request_methods` в
декомпозиции 2026-08-18 — просто не пишется новым кодом), заменена таблицей связи
`method_labs (method_id, lab_id)`. Заявка теперь обязана явно зафиксировать ОДНУ
конкретную лабу из `method_labs` метода — новая колонка `requests.lab_id`, которая
одновременно заменяет и старую роль `methods.lab_id` (нумерация/видимость), и
отдельную `requests.external_lab_id` (упразднена по решению пользователя — была
независимым чекбоксом «внешняя лаборатория», не связанным с методом, что стало
избыточным/потенциально противоречивым после введения `method_labs`).

- `main.go`: `CREATE TABLE method_labs` (`method_id` CASCADE, `lab_id` без CASCADE —
  нельзя удалить лабу, пока она используется методом) + одноразовый backfill
  (`INSERT ... SELECT id, lab_id FROM methods WHERE lab_id IS NOT NULL ON CONFLICT DO
  NOTHING`, безопасен при каждом перезапуске); `ALTER TABLE requests ADD lab_id` +
  backfill из `methods.lab_id` через `method_id` (**критично** — без него все
  существующие заявки стали бы невидимы никому, кроме app-admin, при переходе на
  `requests.lab_id`-ориентированную видимость).
- `references.go`: `Method.LabIDs []int64` (замена `LabID`); новые хелперы
  `loadMethodLabsMap`/`validateLabIDs`; `handleCreateMethod` — `lab_ids` (минимум
  один, каждый должен существовать), транзакция INSERT methods + N×INSERT
  method_labs; `handleListMethods` подгружает `LabIDs` одним доп. запросом (не N+1).
- `lims_refs.go` (`handleUpdateMethodConfig`): опциональный `lab_ids` в PATCH — если
  передан, полностью заменяет набор лабораторий метода (DELETE+INSERT в той же
  транзакции, что и формулы/классификация).
- `requests.go`: `Request.LabID` (замена `ExternalLabID`); новый `loadMethodLabRow`
  (проверяет пару method_id+lab_id по `method_labs`, возвращает оба кода для
  `buildNumbers`); `handleCreateRequest` — тело `methods:[{method_id,lab_id}]`
  (замена `method_ids`+`external_lab_id`), валидирует каждую пару; `requestVisible`/
  `visibleRequestsQuery` резолвят видимость напрямую через `requests.lab_id`
  (сильно проще — больше не нужен JOIN через `methods`).
- `lims_refs.go` (`requestLabID`, гейт результатов/графиков/протокола): тоже
  напрямую через `requests.lab_id` вместо `methods.lab_id`.
- `sync.go`: `PushRequest.LabID`; `pushCreate` валидирует пару через
  `loadMethodLabRow`, как `handleCreateRequest`.
- `email_ingest.go`: новая обязательная переменная `LAB_MAIL_LAB_ID` (лаба,
  которой принадлежит почтовый ящик) — воркер не может интерактивно выбрать лабу
  метода из нескольких, поэтому конфиг фиксирует её явно; `applyApplicationEmail`
  проверяет пару (`method_id` из `LAB_MAIL_METHOD_MAP`, `LAB_MAIL_LAB_ID`) через
  `method_labs`, пишет `requests.lab_id`.
- `dashboard.go`: фильтр `?lab_id=` переведён с `methods.lab_id` (потерял смысл —
  метод не привязан к одной лабе) на `requests.lab_id` (проще и точнее — это и есть
  лаба, которая реально выполняет конкретную заявку). Эндпоинт всё ещё не используется
  никаким плагином (дашборд вынесен), фикс — на будущее.
- **Задеплоено на VDS 2026-08-19** (`docker compose up -d --build lab`, собралось с
  первого раза). **Проверено после деплоя** (`GET /methods`/`GET /requests`/`GET
  /labs` с временным JWT владельца): `method_labs` забэкфиллен (3 метода → лаба 1);
  все 12 существующих заявок получили `lab_id=1`, номера/файлы не пострадали;
  `GET /methods` отдаёт `lab_ids`. Временный скрипт генерации JWT удалён сразу после
  проверки (как всегда в этой сессии — не оставляем credential-скрипты).

## Внешние лаборатории привязаны к внутренним (2026-08-19)

По явному требованию пользователя: внешняя лаборатория (`labs.type='external'`) **не
может существовать самостоятельно** — обязана быть привязана к внутренней при
создании. При этом внешняя лаба **может иметь свои методы, которых нет у внутренней**
(расширяет её возможности, например подрядчик с уникальным оборудованием) — методы не
ограничены по типу лаборатории владельца. Заявки по таким методам должны «попадать»
(быть видны/управляемы) сотрудникам внутренней лабы, потому что у внешней организации
нет пользователей этой системы.

- `main.go`: миграция `labs.parent_lab_id BIGINT REFERENCES labs(id)` (NULL у
  внутренних; у ранее созданных внешних без родителя — переходное состояние, не
  мигрировано автоматически, см. ниже про `FAER`).
- `references.go`: `Lab.ParentLabID`; `handleCreateLab` — `type=external` **требует**
  `parent_lab_id` (400 без него) и проверяет, что он ссылается на существующую лабу с
  `type=internal` (400 иначе); `type=internal` с непустым `parent_lab_id` — тоже 400
  (внутренняя не может иметь родителя). Парная `handleUpdateLab` (`PATCH /labs/{id}`,
  частичный, та же валидация комбинации type+parent_lab_id — эффективное значение
  берётся из тела запроса там, где поле передано, иначе из текущей строки в БД;
  дополнительно отдельно проверяет `parent_lab_id != id`, лаба не может быть родителем
  себе). `handleListLabs` — не-admin ветка теперь видит
  свои лабы (`lab_members`) **плюс** внешние лабы, чей `parent_lab_id` — одна из своих
  (иначе сотрудник внутренней лабы не увидел бы «свою» внешнюю в `GET /labs`, а она
  нужна, например, в select «внешняя лаборатория» sbe-requests).
- `sync.go` (`handlePull`): `parent_lab_id` добавлен в SELECT/скан (сам список labs в
  pull остаётся нефильтрованным по видимости — общий справочник, как раньше).
- **Резолвинг видимости через родителя** (ключевая механика — «заявки на внешнюю лабу
  попадают к внутренней»): везде, где раньше проверялось `lab_members.lab_id = m.lab_id`
  напрямую, теперь `lab_members.lab_id = COALESCE(l.parent_lab_id, l.id)` (JOIN labs l
  ON l.id = m.lab_id) — для внутренней лабы (`parent_lab_id IS NULL`) не меняет
  поведения (резолвится в себя), для внешней — резолвится в родителя:
  - `requests.go`: `requestVisible`, `visibleRequestsQuery` (список/детали заявок).
  - `lims_refs.go`: `requestLabID` (использует `requireLabAccess`/`requireLabRead` —
    гейт записи/чтения результатов, графиков, протокола).
- `lims_refs.go` (`handleSetLabMember`): `lab_members` можно завести только для
  **внутренней** лабы (400 иначе) — у внешней своих участников нет по определению,
  видимость всегда идёт через родителя, а не через несуществующих `lab_members` самой
  внешней лабы.
- Внешняя лаба `FAER` (id=2) изначально была оставлена без `parent_lab_id` (по
  явному решению пользователя — «оставить как есть, разберётесь вручную позже»);
  **обновление**: после появления UI редактирования лаб (см. sbe-lims/AGENTS.md,
  раздел «Настройки») пользователь сам проставил `parent_lab_id = 1` (GG) через
  форму — подтверждено `GET /labs` после деплоя. Также найдена и **не исправлена**
  мимоходом тестовая заявка
  (id=9) с `external_lab_id=1` (указывает на `GG`, внутреннюю — явно тестовые данные
  прошлых сессий, не тронуто).
- Локальной Go-сборки нет — компиляция проверяется сборкой в Docker при деплое (как
  всегда для этого сервиса).

## Справочники: правка/удаление (2026-08-19)

По жалобе из sbe-lims («нет возможности редактировать/удалять испытателей/
оборудование, нет удаления методов, не видно как создавать методы») — CRUD
справочников был неполным (только Create+Read; `sbe-lims/AGENTS.md` уже
документировал их как «CRUD editor+», что было **не соответствием документации
реальности**, а не просто пробелом UI).

- `lims_refs.go`: `handleUpdateInventor`/`handleDeleteInventor`,
  `handleUpdateEquipment`/`handleDeleteEquipment` (частичный PATCH — только
  переданные поля; DELETE). Новые хелперы `isForeignKeyViolation`/`isUniqueViolation`
  (`pgconn.PgError.Code` 23503/23505) — чтобы удаление занятого справочника отвечало
  понятной 409 (`"испытатель используется в результатах испытаний..."` и т.п.), а не
  голой 500.
- `references.go`: `handleDeleteMethod` — тем же паттерном (23503 → 409 «метод
  используется в заявках или справочниках»); на практике метод, по которому уже
  подавались заявки, удалить не получится — это ожидаемо, не баг.
- `main.go`: маршруты `PATCH/DELETE /inventors/{id}`, `PATCH/DELETE /equipment/{id}`
  (editor+, тот же уровень, что create), `DELETE /methods/{id}` (admin, тот же
  уровень, что create методов).
- Создание методов (`POST /methods`) уже существовало на сервере — не хватало формы
  в плагине (см. запись sbe-lims ниже).

## Приём заявок по почте (email-ingestion)

Фоновый воркер внутри сервиса (`email_ingest.go`), опрашивает IMAP-ящик лаборатории
каждые `LAB_MAIL_POLL_INTERVAL_SECONDS`. Дизайн/план:
`docs/superpowers/specs/2026-08-19-lab-email-ingestion-design.md` +
`docs/superpowers/plans/2026-08-19-lab-email-ingestion-plan.md`. Заменяет часть
функциональности десктопной ЛИМС (`LIMS_LPI/service/email_processor.py`,
`email_monitor.py`) для бесшовного перехода — **без переноса исторических писем**
(backfill решается отдельно, позже, по решению пользователя).

**2026-11-19 — опрашивается ТОЛЬКО `LPITrack`.** Результаты из
`Comb`/`Flam`/`FlamProp` больше не принимаются автоматически (решение
пользователя: результаты вводятся формой ЛИМС/мобильным). Код их разбора
(`applyResultEmail`, `applyResultPayload`, `legacyFolderMethodKey`,
`legacyTypeForFolder`) НЕ удалён — это единственный путь точечного восстановления:
`./mailers-lab fetch-mail -folder=Comb -id=<N>` и `fetch-mail-photos`. Чистить
этот код «как неиспользуемый» нельзя: компиляция останется зелёной, а ручное
восстановление сломается молча.

- Папка `LPITrack` (от `lpi@tracker.tn.ru`) — заявки (`type: "application"`) →
  создаёт заявку с `external_id` = число после префикса `LPIZAYAVKINAPRO-`.
- **Курсор UID вместо полного обхода (2026-11-19).** Старый `processFolder` каждые
  2 минуты запрашивал ENVELOPE ВСЕХ писем папки (для ключа дедупа) и не укладывался
  в жизнь IMAP-сессии: Яндекс отдаёт ENVELOPE ~17–37 с на 600 писем и рвёт сессию
  примерно через 2 минуты. На четырёх папках это означало, что Comb успевал через
  раз, Flam — никогда, FlamProp — ни разу (с 2026-09-28 в базе нет ни одного
  результата из почты).
  - Таблица `email_ingest_cursor(folder PK, uid_validity, last_uid, updated_at)`;
    за цикл берётся `last_uid+1 .. min(+emailIngestBatchSize-1, UIDNEXT-1)`,
    пачка `emailIngestBatchSize=200`, `UidFetch` (не `Fetch` — sequence-номера и
    UID не взаимозаменяемы, ошибка была бы молчаливой).
  - Смена `UIDVALIDITY` (папка пересоздана) возвращает чтение на UID 1; новое
    значение пишется тем же upsert, что и продвижение, иначе цикл вечно начинался
    бы с начала.
  - Курсор двигается только по непрерывному префиксу писем, **записанных** в
    `email_ingest_processed` (`advanceCursor`/`settledFromRecorded`): письмо, на
    котором упала БД, остаётся за курсором; битое письмо записывается как `error`
    и папку не стопорит. Дыры в UID (удалённые письма) считаются прочитанными.
  - Пустая строка курсора — штатное первое состояние: после деплоя папка
    разбирается с UID 1 пачками по 200, лишнее отсекает дедуп.
  - **Штатная процедура ремонта изменилась.** «Почистить дедуп и перезапустить»
    больше не перечитывает папку — рестарт продолжает с курсора. Нужно:
    `DELETE FROM email_ingest_processed WHERE folder='LPITrack' AND <условие>` **и**
    `DELETE FROM email_ingest_cursor WHERE folder='LPITrack'`, затем
    `docker compose restart lab` (или точечно `fetch-mail`).
  - **Признак нормы:** лог по Comb/Flam/FlamProp отсутствует не потому, что
    «результаты починились», а потому, что эти папки больше не опрашиваются.
  - Молчание цикла — норма; продвижение пишется строкой
    `email ingest: LPITrack uid A→B (…)`, а стоп на недочитанной пачке —
    `WARNING … пачка X..Y не дочитана`. Без этих строк «курсор встал» неотличим
    от «писем не было».
- **Синонимы атрибута** (2026-08-21, конфигуратор методов): помимо глобальных
  `canonicalFieldNames`/`knownRawFields` ниже, каждый атрибут метода может иметь
  свой `synonyms: string[]` (raw-имя → id атрибута) — проверяется первым
  (`resolveResultKey`), чтобы конфигуратор мог назвать атрибут как удобно, не
  оглядываясь на legacy-имя поля из письма.
- Дедуп по `Message-ID` (или, если письмо его не прислало, псевдо-ключ
  `uid:{folder}:{uid}`) — таблица `email_ingest_processed` (аудит: `raw_payload`,
  `request_id`, `error`). Результат, пришедший раньше заявки — персистентный буфер
  `email_ingest_pending_results`.
  - **Правило изменилось 2026-10-29.** Было: «retry каждый цикл, до 20 попыток,
    потом не удаляется, но не спамит лог». На деле строка не удалялась никогда и
    продолжала крутиться каждые ~2 минуты полтора месяца — `attempts` дошёл до
    35 000, а таблица раздулась до 250 МБ из 266 МБ всей базы (172 строки, все с
    фото в base64, 55 уникальных `external_id`, ни одного совпадения с
    `requests.external_id`).
  - Сейчас: **одна строка на `external_id`** (уникальный индекс
    `uq_email_ingest_pending_external`, `ON CONFLICT (external_id) DO UPDATE` —
    повторно пришедшее письмо обновляет буфер, а не добавляет копию), и судьбу
    строки решает **возраст**: после `pendingResultMaxAge` (30 дней) она
    переносится в `email_ingest_pending_results_archive` одной транзакцией
    (`archivePendingResult`). Архив, а не `DELETE`: это данные письма, которое
    человеку ещё может понадобиться; чистится отдельно вручную.
  - Решение о судьбе строки — чистая `pendingRowDecision(age)`, покрыта
    `TestPendingRowDecisionKeepsYoungAndMovesOldToArchive`. Счётчик `attempts`
    остаётся как история и на решение не влияет: опрос идёт каждые ~2 минуты, и
    по счётчику запись выбывала бы через час, хотя заявка может прийти намного
    позже.
  - Миграция схлопывает уже накопленные дубли
    (`DELETE … USING … WHERE a.external_id = b.external_id AND a.id < b.id`) и
    только потом строит уникальный индекс — обратный порядок упал бы на старой
    таблице. Остаётся самая свежая строка каждого номера; старые копии при этом
    удаляются без переноса в архив — на 2026-10-29 их содержимое уже было выгружено
    в каталог бэкапов на хосте (`pending_results_archive*.jsonl`) и в оба бакета.
  - **Задеплоено 2026-10-29** (`docker compose up -d --build lab`, коммит `fdca239`
    на `backend`): health `ok`, в живой БД есть и старый первичный ключ, и новый
    `uq_email_ingest_pending_external`, таблица архива создана. Версия плагина не
    поднималась — TS не менялся.
- `results.go`: `handleCreateResult` разбит — тело вынесено в переиспользуемую
  `saveResultSeries(ctx, requestID, methodID, inventorID, seriesNum, values,
  photoBefore, photoAfter)`, вызывается и HTTP-хендлером, и воркером напрямую (без HTTP).
- **Безопасно по умолчанию**: без `LAB_MAIL_ENABLED=true` воркер не стартует (лог
  `email ingest: disabled`), остальной сервис работает как раньше — можно задеплоить
  код без риска, включить отдельным шагом с реальными учётными данными.
- Конфиг: `LAB_MAIL_IMAP_SERVER`/`LAB_MAIL_LOGIN`/`LAB_MAIL_PASSWORD`/
  `LAB_MAIL_POLL_INTERVAL_SECONDS` (default 120)/`LAB_MAIL_METHOD_MAP` (JSON
  `{"method1":1,...}` — код метода из письма → `methods.id`)/`LAB_MAIL_ENABLED`.
  `LAB_MAIL_METHOD_MAP` нужен и при опросе одной папки: у легаси-заявок
  `LPITrack` метод извлекается только из `aim_indicator`
  (`legacyMethodKeyFromAimIndicator`), поэтому живое значение обязано содержать
  все три ключа — `method1`/`method2`/`method3`, иначе заявки на ГВ/РП уйдут в
  `unknown method`. Пустая карта выключает воркер целиком.
- Зависимости: `github.com/emersion/go-imap` (client, read-only, `BODY.PEEK[]` —
  письма не помечаются прочитанными) + `golang.org/x/text/encoding/charmap`
  (декодирование `windows-1251`/`koi8-r` — письма трекера/форм не всегда utf-8).
  **Намеренно не добавлены в `go.mod` руками** (нет возможности проверить актуальные
  версионные теги без сети на этой машине) — `GOFLAGS=-mod=mod` в Dockerfile
  разрешает `go build` самостоятельно резолвить и добавить новые `require` при
  сборке на сервере (там сеть есть; тот же механизм, которым в это го.mod попали
  `jackc/pgx`/`golang-jwt`, см. «Статистика ошибок и отступлений» ниже).
- ⚠️ **Известная проблема конфигурации методов, не исправлена** (найдена при
  подготовке дизайн-спеки, требует правки **до** включения в проде): конфиг метода
  `GG-M1` (`formulas`/`classification`) ссылается на параметр `comb_length`
  (единственное значение), а реальные письма Яндекс.Формы шлют `Comb_lenth_1`..`4`
  (4 отдельных замера, опечатка «lenth» — в самом названии поля формы). Пока не
  исправлено — `comb_grade`/`mass_loss_grade` не посчитаются для реальных писем
  этого метода (структура сохранится верно, просто агрегация не найдёт параметр).
- **Реализовано и задеплоено (safe-режим, 2026-08-19)**: код написан (`email_ingest.go`
  новый, `main.go`/`results.go` правки), локальной компиляции не было (тулчейн не
  установлен) — первая проверка компиляции прошла прямо в Docker-сборке на сервере,
  зелёная с первого раза. `go.mod` не трогали руками — `GOFLAGS=-mod=mod` сам нашёл и
  добавил `github.com/emersion/go-imap v1.2.1` и `golang.org/x/text v0.18.0`
  (транзитивно `go-sasl`). Задеплоено на VDS (`docker compose up -d --build lab`),
  `health` → `{"status":"ok"}`, лог подтверждает `email ingest: disabled`
  (`LAB_MAIL_ENABLED` не выставлен) — сервис работает как раньше, воркер не стартовал.
  **Следующий шаг** (по отдельному подтверждению): выставить `LAB_MAIL_*` в
  серверный `.env` с реальными учётными данными `lpitn@yandex.ru` и
  `LAB_MAIL_ENABLED=true`, пересоздать контейнер, пройти E2E из спеки. Также перед этим
  шагом нужно поправить конфиг метода `GG-M1` (см. предупреждение выше о
  `comb_length`/`Comb_lenth_1..4`).

## Буфер результатов приборов — instrument_result_buffer (2026-08-28)

По решению пользователя (переработка WP3d — TDT Reader): прибор (десктопное
приложение, первый потребитель — TDT Reader, метод ГГ) **не знает и не должен
знать** номер заявки/серии — риск пришить результаты не к тому эксперименту при
ручном вводе номера в отдельностоящую программу. Вместо прямой записи в
`measurement_results` прибор шлёт данные в промежуточный буфер и предъявляет
только hash; связывание с конкретной заявкой происходит на стороне формы
испытателя (где номер заявки/серии уже корректно выбран контекстом).

- `main.go`: `CREATE TABLE instrument_result_buffer (hash TEXT PRIMARY KEY,
  values JSONB NOT NULL, created_by TEXT, created_at, consumed_at,
  consumed_by_result_id BIGINT REFERENCES measurement_results(id) ON DELETE SET
  NULL)`. Роут `POST /api/lab/instrument-buffer` — обычный `editor`-уровень, без
  `requireLabAccess` (прибор не привязан к лаборатории/заявке).
- `results.go`:
  - `handleCreateInstrumentBuffer` — `{hash, values}` → `INSERT ... ON CONFLICT
    (hash) DO NOTHING` (повторная отправка того же hash — например ретрай после
    обрыва связи из локального журнала прибора — безопасный no-op, не ошибка).
  - `claimInstrumentBuffer(hash)` — атомарно `UPDATE ... SET consumed_at = now()
    WHERE hash = $1 AND consumed_at IS NULL RETURNING values`: один и тот же hash
    нельзя случайно прикрепить к двум разным заявкам — повторная попытка получает
    0 строк и понятную ошибку, а не тихий дубль. Сам факт нахождения записи по
    hash — и есть проверка целостности (опечатка/чужой hash просто не найдётся).
  - `handleCreateResult` — новое опциональное поле `instrument_hash`: если
    передано, `claimInstrumentBuffer` вызывается до `saveResultSeries`,
    вернувшиеся `values` домержены в `req.Values` (не перетирают явно переданные
    поля формы); после успешного сохранения — best-effort
    `linkInstrumentBufferResult` (проставляет `consumed_by_result_id` для
    прослеживаемости, ошибка только логируется — целостность уже обеспечена
    claim'ом выше).
- Задеплоено на VDS (`scp` + `docker compose up -d --build lab`, health ok).
  E2E на сервере (ручной JWT): повторная отправка одного hash — идемпотентна
  (одна строка, значения не изменились); повторный claim того же hash — 0 строк
  (ожидаемая ошибка). Тестовые данные удалены после проверки.
- **Живой E2E с реальным hash из TDT Reader (2026-08-28) нашёл и исправил баг**:
  `handleCreateResult` вызывал `claimInstrumentBuffer` (помечает `consumed_at`)
  ДО `saveResultSeries` — если `saveResultSeries` падал ПОСЛЕ успешного claim
  (например ошибка формулы — не хватает вручную вводимого параметра типа
  `mass_before`, которого прибор не знает), hash оказывался "сожжён" навсегда:
  `claimInstrumentBuffer` ищет только `consumed_at IS NULL`, повторный claim
  тем же hash больше не находил строку, данные из буфера терялись без
  возможности повтора. Исправлено: новая `releaseInstrumentBuffer(hash)` —
  `UPDATE ... SET consumed_at = NULL WHERE hash = $1 AND consumed_by_result_id
  IS NULL`, вызывается в error-ветке `handleCreateResult` сразу после неудачи
  `saveResultSeries`, если `req.InstrumentHash != ""`. Best-effort (ошибка
  только логируется). Проверено живьём на реальном hash из буфера (отправлен
  настоящим TDT Reader): 1) submit с пустыми `values` → формула упала на
  `mass_before` → `consumed_at` откатился в NULL (подтверждено); 2) повторный
  submit того же hash с `mass_before`/`mass_after` → успех, результат создан,
  `consumed_by_result_id` проставлен корректно, все значения из буфера
  (tp1-4_smog, temp_of_smog, smoke_temp_curve) корректно смержены с вручную
  введёнными mass_before/mass_after. Тестовые заявка/объект/результат/буфер
  удалены после проверки, продакшн-данные (317 реальных заявок) не тронуты.
  Задеплоено (`results.go`, md5 сверен, health ok).
- Пока не реализовано: клиент (Python-приложение TDT Reader) ещё не переведён на
  этот флоу (текущая задеплоенная версия приложения шлёт данные напрямую с
  номером заявки/серии — предыдущая итерация WP3d) — планируется отдельным
  раундом доработки (+ локальный журнал последних 20 измерений с ретраем и
  повторным показом hash/QR). Поле в форме испытателя («вставить hash») пока не
  добавлено ни в один клиент (sbe-lims/sbe-lims-mobile) — не commit/push (только
  локально на ветке `backend`), изменения не бампят версию плагина sbe-lims (это
  чисто бэковая доработка, TS/JS клиента не менялись).

## Исходящая почта — результаты заказчику + дубль в LPITrack (WP2, 2026-08-28)

См. `docs/superpowers/specs/2026-08-28-sbe-lims-outbound-email-design.md` +
`docs/superpowers/plans/2026-08-28-sbe-lims-outbound-email-plan.md`. `lab-service`
раньше умел только ПРИНИМАТЬ почту (`email_ingest.go`, IMAP) — теперь умеет и слать.

- Новый файл `outbound_email.go`: `sendMailWithAttachment` — тот же паттерн, что
  `sbe-core/auth-service/email.go sendMail` (net/smtp, exim-релей, STARTTLS с
  самоподписанным сертификатом), расширенный под MIME multipart/mixed (текст +
  docx-вложение) и RFC 2047 (Subject с кириллицей корректно кодируется —
  оригинальный `sendMail` этого не делал, для служебных писем сходило с рук,
  для клиентских писем с протоколом решил не рисковать).
- `labs.auto_send_email` (новая колонка, default false) — per-lab переключатель
  автоотправки; `sent_emails` — журнал КАЖДОЙ попытки (успех и неудача
  одинаково, видимость важнее) и одновременно защита от повторной АВТОотправки
  (`hasSentEmail` проверяет только `success=true`).
- Триггер — `triggerCompletionEmails`, вызывается из ДВУХ мест (оба меняют
  `requests.status`): `handleSetRequestStatus` (`requests.go`) и
  `handleKanbanMove` (`kanban.go`) — только при РЕАЛЬНОМ переходе в completed
  (`existing.Status != "completed" && new == "completed"`), в фоновой
  горутине (`go ...`, `context.WithoutCancel`) — не блокирует ответ на смену
  статуса отправкой почты. `shouldAutoSend` — чистая функция без БД/сети
  (юнит-тесты в `outbound_email_test.go`).
- `POST /requests/{id}/send-email` (`handleSendRequestEmail`) — ручная кнопка,
  шлёт оба письма безусловно (без проверки `auto_send_email`/журнала).
  `GET /requests/{id}/sent-emails` — журнал для карточки заявки.

### Живой E2E нашёл реальный инфраструктурный баг (не в коде — в docker-compose)

Первая попытка (`LAB_SMTP_HOST` по умолчанию `localhost`) — `dial tcp
[::1]:25: connection refused`: контейнер `lab` не имеет доступа к `exim` на
хосте через `localhost` (это loopback КОНТЕЙНЕРА, не хоста). auth-service
(уже рабочий эталон) использует `SMTP_HOST=host.docker.internal` — добавил
`LAB_SMTP_HOST=host.docker.internal` в `docker-compose.yml` для `lab`, но
получил ВТОРУЮ ошибку: `lookup host.docker.internal: no such host`. Причина:
`host.docker.internal` — не встроенное поведение Docker на Linux (в отличие
от Docker Desktop Mac/Windows), нужен явный `extra_hosts:
["host.docker.internal:host-gateway"]` на КАЖДОМ сервисе, которому это
нужно — у `auth-service` он уже был (пропустил при первом чтении compose,
смотрел только `environment:`), у `lab` — не было. Добавлен. После этого —
оба письма (`customer`/`lpitrack`) реально ушли через exim, `success=true`.
**Урок для будущих сервисов**: любой НОВЫЙ сервис в этом compose, которому
нужен доступ к хостовым ресурсам (exim и т.п.) через `host.docker.internal`,
обязан сам получить `extra_hosts` — это не наследуется и не общее для сети
`internal`, настраивается per-service.

Изменения `docker-compose.yml` на сервере (не в git — сервер не
версионируется, см. общее правило проекта): `LAB_SMTP_HOST`/`_PORT`/`_FROM`/
`_SKIP_VERIFY`, `LAB_LPITRACK_EMAIL` (= `LAB_MAIL_LOGIN`, тот же ящик
`lpitn@yandex.ru` — легаси десктопная ЛИМС мониторит его же как инбокс),
`extra_hosts` для `lab`. Провалидировано `docker compose config --quiet`
перед применением, минимальный диф проверен построчно.

Живой E2E (тестовые лаба/метод/объект/3 заявки, удалены после проверки,
продакшн не тронут): (1) `auto_send_email=true` + `external_id` заполнен →
оба письма ушли, `success=true`, обе строки журнала; (2) повторный
туда-обратно перевод в completed → НИ ОДНОЙ новой авто-записи (защита от
дублей работает); (3) ручная кнопка `POST .../send-email` → 2 новые записи
`triggered_by='manual'`, независимо от уже отправленного; (4) заявка БЕЗ
`external_id` → только customer-письмо, ни одной lpitrack-записи (не ошибка,
просто неприменимо); (5) `auto_send_email=false` → ни одного автописьма,
журнал пуст. **Примечание**: тесты (1)/(3) реально отправили письма на
настоящие адреса — `polishchuk@tn.ru` (владелец, для проверки) и
`lpitn@yandex.ru` (реальный ящик трекера LPITrack) — это было необходимо для
честной проверки SMTP-транспорта, письма НЕ удалялись (нет доступа
удалить из внешнего ящика без отдельного запроса на IMAP-удаление).

### Фикс: текст письма заказчику должен явно называть external_id (2026-08-28)

Живая жалоба пользователя по итогам реального письма: пустое вложение —
ожидаемо (тестовая заявка без результатов), но текст письма называл только
внутренний номер ЛИМС (`CustomerNumber`), а для заявки переходного периода
(есть `external_id`) заказчик узнаёт её именно по этому номеру — письмо должно
называть его явно. Новая чистая функция `customerEmailContent(req) (subject,
body string)`: если `ExternalID != ""` — и тема, и текст письма ведут с
`№{external_id}`, тело дополнительно поясняет `(учётный номер в ЛИМС системе —
{CustomerNumber})` — оба номера видны, прослеживаемость внутри ЛИМС не
теряется. Без `external_id` — как раньше, только `CustomerNumber`. Юнит-тесты
(`TestCustomerEmailContentWith(out)ExternalID`) — проверяют оба случая.
Задеплоено (`gofmt`/`go build`/`go vet`/`go test` чисто, md5 сверен, health
ok) — новую живую отправку не гонял (тело уже покрыто юнит-тестом с теми же
значениями формата, повторно слать письма на реальные адреса ради этого не
стал).

## ⚠️ Найден и исправлен реальный баг: вторая+ серия могла молча теряться (2026-08-28)

**Обнаружено живым E2E при разработке WP3a**, не связано с WP3a напрямую — баг
существовал и раньше, в уже работающем коде. **Серьёзность**: тихая потеря
данных без ошибки — заявка, в которую добавляли вторую/третью серию через
`POST /requests/{id}/results` БЕЗ явного `series_num` (сервер сам назначает
следующий — так до сих пор делала кнопка «Добавить серию» на десктопе и делает
мобильный сценарий добавления новой серии), могла потерять эту серию целиком.
Email-путь (`email_ingest.go`) не подвержен — он передаёт свой явный номер
серии, не пользуется автоназначением.

**Механизм**: `uq_meas_req_method_series` — уникальный индекс на
`(request_id, method_id, series_num)`, **не различающий** `is_statistical_row`.
Стат-строка (авто-статистика по всем сериям, `recomputeStatistics`) раньше
занимала `nextSeriesNum()` — ТОТ ЖЕ номер, что получит следующая настоящая
серия. Хронология: серия 1 → стат-строка встаёт на номер 2 → **серия 2**
отправляется на номер 2 → упирается в тот же уникальный индекс → `ON CONFLICT
(...) DO UPDATE` молча ПЕРЕЗАПИСЫВАЕТ values стат-строки данными новой
серии, но `is_statistical_row` не меняется (не входит в `SET`) — запись
остаётся помеченной как статистическая → тот же вызов `recomputeStatistics`
сразу следом **удаляет** все строки с `is_statistical_row=true` — и удаляет
именно её, то есть только что отправленные данные серии 2 целиком. Новая
стат-строка встаёт на тот же номер — и следующая (серия 3) наступает на те же
грабли. **Работает только для самой первой серии заявки+метода — начиная со
второй, автоназначенный номер гарантированно уже занят стат-строкой.**

**Исправлено**: стат-строка теперь получает фиксированный `series_num = -1`
(вне диапазона настоящих серий, которые всегда `>= 1`) вместо
`nextSeriesNum()` — гарантированно никогда не пересекается ни с одной
настоящей серией. `nextSeriesNum()` как функция не тронута — по-прежнему
верно назначает следующий номер НАСТОЯЩЕЙ серии (не читает и не пишет `-1`).
`-1` нигде, кроме `uq_meas_req_method_series`, не используется как значимое
число — `loadStatsRow`/протокол/клиенты обращаются к стат-строке только по
`is_statistical_row=true`, `series_num` этой строки нигде не отображается.

**Не восстановлено**: если этот баг уже срабатывал на реальных заявках раньше
(до этого фикса) — потерянные данные ВТОРОЙ/ТРЕТЬЕЙ серии восстановить
нельзя (перезаписаны, затем удалены, без следа). Признак, что заявка МОГЛА
пострадать: у неё есть стат-строка (`is_statistical_row=true`) с
`source_series_count=1`, но пользователь предполагал больше одной серии —
это не различимо от «действительно была одна серия» без дополнительного
контекста, установить постфактум малореально.

Живой E2E фикса (тестовая заявка, метод РП, лаборатория ЛПИ, удалена после
проверки): 3 серии подряд без явного `series_num` → все 3 сохранились
корректно (было: только последняя выживала до следующей отправки, потом и она
терялась); правка существующей серии (`series_num` явно) — как и раньше,
апсерт на месте, без создания новой строки.

## ⚠️ Найден и исправлен реальный баг: фото «до/после» из мобильного пикера не показывалось в таблице результатов (2026-08-28)

Живая жалоба пользователя на заявке 287/2026 (id=1378): загрузил через мобильный
"Фото до испытания"/"Фото после испытания" (см. WP3a ниже, `renderPhotoUploadPicker`
в `sbe-lims-mobile`) jpg/gif/png для серии 2 — все три показывались в плагине
«Заявки» как обычное вложение заявки (`req.files`, ожидаемо — `uploadFileBytes`
регистрирует ЛЮБОЙ загруженный файл там), но ни один не появился как изображение
в таблице «📊 Результаты испытания» (`getProtocolHTML`, kind="ui").

**Причина**: две НЕЗАВИСИМЫЕ системы хранения фото, из которых протокол умел
рисовать `<img>` только для одной:
1. Фото-**атрибуты** метода (`data_type="photo"`, значение лежит в
   `measurement_results.values[attribute_id]`, например `photo_before_test`/
   `photo_after_test` у ГГ) — их и рисовал `renderTableHTML`/`renderTableDocx`
   (`protocol.go`) уже давно (см. §Калибровочная кривая для контекста
   фото-атрибутов).
2. Top-level колонки `measurement_results.photo_before`/`photo_after` — куда
   ПИШЕТ мобильный "Фото до/после испытания" (изначально задуманы для
   авто-сопоставления фото из входящих писем, `email_ingest.go`). Протокол их
   вообще не читал — ни в HTML, ни в DOCX, независимо от формата файла.

Серия 1 этой же заявки показывала фото нормально, потому что была введена
так, что значения попали в `photo_before_test`/`photo_after_test` (атрибуты).
Серия 2 (мобильный пикер) — молча проваливалась в пустоту рендера.

**Фикс**: новые `TableColumn.Kind` = `"photo_before"` / `"photo_after"` — читают
top-level колонки НАПРЯМУЮ, отдельно от `values`/фото-атрибутов:
- `results.go`: `loadSeriesPhotos(requestID, methodID)` — параллельный
  `loadSeriesValues` запрос (тот же WHERE/ORDER BY, чтобы индексы серий
  совпадали), возвращает `[]string` до/после. Намеренно ОТДЕЛЬНАЯ функция, не
  подмешивание в `values`: `loadSeriesValues` переиспользуется
  `buildFormulaEnv`/агрегацией/экспортом/графиками — заливать туда
  photo_before/photo_after означало бы риск случайно потянуть URL фото в
  DSL-формулу или CSV/XLSX-экспорт.
- `protocol.go`: `placeholderCtx` += `photoBefore`/`photoAfter []string`
  (параллельно `series`, индекс = серия); `seriesPhotoAt(ctx, kind, i)` —
  bounds-checked доступ; `renderTableHTML`/`renderTableDocx` — новые ветки для
  `Kind == "photo_before"/"photo_after"` (тот же `<img>`/`<w:drawing>` через
  `photoRegistry`, что уже было у фото-атрибутов); `tableColumnHeader` — дефолтные
  подписи "Фото до испытания"/"Фото после испытания" (переопределяемые `label`,
  как у `series_no`).
- `block-editor.ts` (десктопный конфигуратор, sbe-lims v0.2.23): "📷 Фото до
  испытания"/"📷 Фото после испытания" — две новые фиксированные опции в
  селекторе колонок таблицы результатов, рядом с "Серия (номер по порядку)".
  Админ добавляет их в любую таблицу как обычную колонку (drag-reorder,
  подпись переопределяема), НЕ атрибут — не нужно ничего настраивать в
  input_parameters/operator_form метода.
- Тест: `protocol_test.go` `TestRenderTableHTMLPhotoBeforeAfterColumn` —
  разные серии с/без before и после, дефолтные и переопределённые подписи.
- **Живой E2E на реальной заявке 287/2026** (id=1378, метод ГГ, id=1;
  подтверждено пользователем): добавил `{kind:"photo_before"}`/
  `{kind:"photo_after"}` в существующую таблицу "Приложение" метода ГГ
  (`PATCH /methods/1`, presentation.blocks) — `POST /requests/1378/protocol
  ?template=ui&format=html` до фикса не содержал `<img>` для серии 2 (только
  для серии 1, через фото-атрибуты); после — оба фото серии 2 нашлись как
  отдельные `<img src="…file-redirect?key=…main-1000055416.jpg" …>` рядом с
  уже существующими колонками фото-атрибутов. Реальная production-заявка не
  повреждена — правка presentation чисто аддитивная (2 новые колонки в конце
  существующей таблицы).

### Доработка того же дня: две живые жалобы после первого фикса фото-колонок

**1. Колонки photo_before/photo_after добавлены РЯДОМ со старыми
фото-атрибутными колонками (не вместо них)** — на заявке 287/2026 после
первого фикса в таблице оказалось 4 фото-колонки сразу: старые
`photo_before_test`/`photo_after_test` (атрибуты, фото серии 1) и новые
`photo_before`/`photo_after` (top-level, фото серий 2/3). Жалоба пользователя:
"не понятно, почему фотографии второй и третьей серии зарендерились в
отдельные колонки". Это не баг рендера (каждая колонка честно показывает
СВОЙ источник) — а следствие того, что для этой конкретной заявки/метода
одновременно существуют ДВЕ независимые механики фото (см. запись выше),
и серия 1 введена одним способом, серии 2/3 — другим. Исправлено НЕ кодом, а
живой правкой данных/конфига этой заявки (с явного разрешения пользователя,
т.к. это реальная production-заявка, а не тестовая — оба прямых SQL/API-write
без такого разрешения заблокировал классификатор безопасности auto-mode):
  - Значения `photo_before_test`/`photo_after_test` серии 1 скопированы в её
    top-level `photo_before`/`photo_after` — ЧЕРЕЗ штатный
    `POST /requests/{id}/results` (тот же апсерт, что у "✏️ Править" на
    десктопе/мобильного ввода), `values` серии не менялись, формулы
    пересчитались к тем же значениям (идемпотентно).
  - Колонки `{kind:"attribute", attribute_id:"photo_before_test"}`/
    `..._after_test"}` убраны из таблицы "Приложение" метода ГГ (`PATCH
    /methods/1`) — остались только 2 новые top-level колонки. Атрибуты
    `photo_before_test`/`photo_after_test` НЕ удалены из метода (только их
    колонки в этой таблице) — они использовались единственно здесь (проверено
    grep по всему конфигу метода), но сама возможность вводить фото как
    атрибут (data_type="photo") у метода осталась.
  - Живой E2E после обеих правок: `POST .../protocol?template=ui&format=html`
    — все 3 серии показывают фото в ОДНИХ и тех же 2 колонках "Фото до
    испытания"/"Фото после испытания" (серия 1 — оба фото, серии 2/3 — только
    "до", т.к. "после" не грузили).

**2. Расчёт формулы блокировал сохранение ВСЕЙ серии, если не хватало
операнда** — жалоба пользователя: ввёл "Масса до" (mass_before), ещё не ввёл
"Масса после" (mass_after) → ошибка расчёта mass_loss, форма не даёт
переключиться на другую серию. Тот же класс бага, что уже нашли и починили
25.08 для aggregated-формул (`evalAggregatedFormulas`) — только для
series-уровня цена была ещё выше: `saveResultSeries` вызывал `applyFormulas`
ДО `INSERT`, поэтому ошибка ОДНОЙ производной формулы отменяла запись ВСЕХ
введённых значений серии целиком (не только саму формулу), а раз "переключение
серии" в мобильном UI — это неявное сохранение (см. WP3a ниже), форма
переключиться не могла. Прямое требование пользователя: "заполнение формы не
должно зависеть от расчётов" — испытатель может готовить следующую серию, пока
не закончил текущую, ввод не обязан идти по порядку зависимостей формулы.
  - `applyFormulas` теперь делегирует в новую чистую функцию
    `evalSeriesFormulas` (симметрично `evalAggregatedFormulas`) — формула,
    которую не удалось посчитать, ПРОПУСКАЕТСЯ (с логом), а не прерывает весь
    проход; цель просто остаётся неопределённой в values, остальные формулы и
    сам INSERT выполняются как обычно.
  - Тест: `results_test.go` `TestEvalSeriesFormulasSkipsFailingFormulaContinuesRest`
    — формула ДО сломанной и ПОСЛЕ досчитываются, сама сломанная (не хватает
    mass_after) отсутствует в результате, aggregated-формула в этот проход не
    попадает.
  - Живой E2E (тестовая заявка, метод ГГ, удалена после проверки):
    `values={"mass_before":"500","place":"ЛПИ"}` без `mass_after` →
    `HTTP 200`, `mass_before`/`place` сохранены, `mass_loss` в результате
    отсутствует (было: `HTTP 400`, ничего не сохранялось).

## Таймер, захват события, лог наблюдений (WP3c ч.2, 2026-08-28) — WP3 закрыт целиком

Спека/план: `docs/superpowers/specs/2026-08-28-sbe-lims-timer-widget-design.md`
+ `-plan.md`. Последняя часть WP3 (3a/3b/3c-ч.1/3d уже были готовы). Роадмап:
«секундомер + кнопка «Воспламенение», останавливающая эксперимент и
заполняющая время/факт; «стандартные наблюдения» — кнопки типа «Вспышка»/
«Пробежка пламени», пишущие событие+время в лог».

**Находка**: «воспламенение» уже существовало как данные —
`email_ingest.go` знает `flam_ignition`/`flam_time` как обычные raw-имена из
legacy-писем метода «Flam» — кнопка «Зафиксировать событие» просто пишет в 2
уже существующих обычных атрибута метода, новой модели данных не
понадобилось. «Лог наблюдений» — новый `data_type="event_log"` (массив
`{label, seconds}`), сервер его НЕ парсит структурно нигде, кроме
форматирования вывода (см. ниже).

- Backend не менялся почти нигде — ТОЛЬКО форматирование вывода
  (`protocol.go`): новый `formatEventLog(v any) string` — `event_log`-атрибут
  в читаемый текст `"label1 (Ns); label2 (Ms)"` вместо `fmtVal()`-дампа
  Go-структуры (та же причина, что уже была у `[object Object]` для
  curve-массивов). Добавлена ветка в ОБЕИХ парах путей (HTML+DOCX, таблица+
  инлайн-плейсхолдер) — `renderTableHTML`/`renderInlineHTML`/
  `renderInlineDocxRuns`/`renderTableDocx`, по образцу уже существующей для
  `DataType=="photo"`.
- **⚠️ Найден и исправлен реальный баг при написании юнит-теста** (не при
  живом использовании — эта возможность ещё не была доступна испытателям):
  одиночный плейсхолдер `event_log`/`photo` вне таблицы БЕЗ явного `Agg`
  ("first"/"last") резолвился в `nil` — `aggregateSeries()` по умолчанию
  считает `avg()` по числам, а нечисловое значение (массив/URL) не попадает
  в список чисел → пустой список → `nil`. Для `photo` эта дыра НИКОГДА не
  проявлялась живьём: клиентский picker плейсхолдеров (`block-editor.ts`
  `renderAggChoice`) уже ограничивал выбор до `['first','last']` для фото
  атрибутов с 2026-08-24 — просто раньше не было НИКАКОГО теста, который бы
  это проверял и/или использовал `event_log` тем же путём. Исправлено:
  `renderAggChoice` теперь применяет то же ограничение к `event_log`
  (переименован параметр `photoOnly` → `seriesOnly`, отражает более широкое
  назначение).
- **Ещё один найденный и исправленный баг** — `MethodOperatorForm` (Go)
  структурно был `{Fields []OperatorFormField}` — при ЛЮБОМ чтении/повторной
  сериализации `operator_form` (например `GET /methods`) поле `timer`
  (клиентская схема, сервер его не хранит структурно) молча ТЕРЯЛОСЬ, даже
  если реально сохранилось в JSONB колонке при `PATCH`. Найдено живым E2E
  (сохранил `timer`, перечитал — пусто). Исправлено: `MethodOperatorForm`
  += `Timer json.RawMessage` (`json:"timer,omitempty"`) — сервер по-прежнему
  НЕ интерпретирует его структуру, просто больше не теряет при round-trip.
- Тесты (`protocol_test.go`): `TestFormatEventLog` (несколько записей,
  пустой/не-массив, запись без `label`), `TestRenderTableHTMLEventLogColumn`,
  `TestRenderInlineHTMLEventLogPlaceholder` (с явным `Agg:"last"` — без него
  тест ловит именно баг выше).
- **Живой E2E** (throwaway-метод id=8 с `input_parameters`
  boolean+float+event_log + `operator_form.timer` с обоими блоками,
  throwaway-заявка — оба удалены после проверки): конфиг `timer`
  сохранился и вернулся при повторном чтении (после фикса выше); сохранение
  серии с `ignited="Да"`, `ign_time=45`, `observations=[{label,seconds}×2]`
  прошло; таблица результатов протокола показала `event_log`-колонку как
  `"Flash (10с); FlameRun (30с)"` — читаемо, не дамп.

Клиентский рендер (таймер-виджет, конфигуратор) — см. `sbe-lims/AGENTS.md`
(v0.2.25) и `sbe-lims-mobile/AGENTS.md` (v0.1.13).

### Редизайн: список кнопок вместо одной фиксированной (2026-08-29)

Живая жалоба пользователя после тестирования формы: (1) единственная жёстко
названная кнопка «🔥 Зафиксировать событие» не подходит — лаборатории называют
разные события по-разному, у каждого свой результат (напр. метод ГВ:
«Зафиксировано воспламенение» должно заполнять 2 поля и останавливать таймер,
а «зафиксирована вспышка до 5 с»/«зафиксирована пробежка пламени» — только
писать в лог, НЕ останавливая таймер); (2) лог наблюдений было непонятно как
использовать; (3) формат лога должен быть «N сек - label» (время ПЕРЕД
названием), а не «label (Nс)».

- `MethodOperatorForm.timer` — было `{capture?, log?}` (ровно один capture +
  один log-список), стало `{buttons: Array<{label, action}>}` — каждая кнопка
  независимо выбирает `action.kind`: `"capture"` (2 поля, стоп таймера) или
  `"log"` (запись в `event_log`-атрибут, таймер не останавливается). Backend
  НЕ меняется структурно — `Timer` остаётся `json.RawMessage`, сервер по
  прежнему не интерпретирует его содержимое.
- `formatEventLog` (`protocol.go`) — формат исправлен на `"%s сек - %s"`
  (seconds, затем label), было `"%s (%sс)"`. Обновлены `TestFormatEventLog`/
  `TestRenderTableHTMLEventLogColumn`/`TestRenderInlineHTMLEventLogPlaceholder`.
- **⚠️ Найден и исправлен ЕЩЁ ОДИН реальный баг того же класса, что уже был у
  `Timer`** (см. выше) — но на этот раз ДЕЙСТВИТЕЛЬНО ЖИВОЙ, не только
  теоретический: `OperatorFormField` (Go) был `{AttributeID, Label, Required,
  HelpText}` — БЕЗ полей под `default`/`visibility` (WP3c ч.1, уже отгружено
  живьём v0.2.24/v0.1.12) и новый `suggestions`. Проверено на реальном
  продовом методе «ГВ» (id=2, `samples_in_date.default={"kind":"today"}`,
  настроено админом ранее): `GET /methods` ДЕЙСТВИТЕЛЬНО отдавал это поле без
  `default` — то есть баг был живым в проде, просто ещё никто не заметил
  (клиент рендерит форму по свежесохранённому объекту в памяти конфигуратора,
  не по повторному `GET`, поэтому пропажа не была видна сразу). Исправлено
  тем же паттерном, что `Timer`: `OperatorFormField` += `Default`/
  `Visibility`/`Suggestions` как `json.RawMessage` (opaque, сервер не
  интерпретирует).
- **Миграция реальных данных**: метод «ГВ» (id=2) — единственный в проде с
  настроенным `timer` — имел старую форму `{capture:{...}, log:{attributeId:
  "", events: []}}` (log НИКОГДА не был реально настроен — пустой
  `attributeId`). Мигрирован через `PATCH /methods/2` в новую форму:
  `{buttons: [{label: "Зафиксировано воспламенение", action: {kind:
  "capture", booleanFieldId: "flam_ignition", secondsFieldId: "flam_time"}}]}`
  — сохраняет ТО ЖЕ поведение, что уже работало. Лог для ГВ (вспышка/пробежка
  пламени) НЕ настроен — нет `event_log`-атрибута в методе; админ должен
  завести его и добавить log-кнопки через конфигуратор сам, если нужно.
- Клиент (оба) — защита `Array.isArray(timer.buttons)` перед рендером/
  инициализацией конфигуратора: старая форма `{capture,log}` (если где-то ещё
  не мигрирована) не должна ронять форму `TypeError`, просто не показывает
  таймер.
- **Живой E2E** (throwaway-метод id=9, throwaway-заявка id=1420, оба удалены
  после проверки): `operator_form` с `suggestions` на текстовом поле и новым
  `timer.buttons` (1 capture + 1 log) сохранён и вернулся при повторном
  чтении без потерь; серия с `obs_log=[{label:"зафиксирована вспышка до 5 с",
  seconds:150},{label:"зафиксирована пробежка пламени",seconds:155}]` —
  таблица протокола и инлайн-плейсхолдер (`Agg:"last"`) показали ТОЧНО
  `"150 сек - зафиксирована вспышка до 5 с; 155 сек - зафиксирована пробежка
  пламени"` — прямое совпадение с примером пользователя.

Клиентский рендер (кнопки таймера, подсказки-suggestions, конфигуратор) — см.
`sbe-lims/AGENTS.md` (v0.2.26) и `sbe-lims-mobile/AGENTS.md` (v0.1.14).

## WP5 — «№ серии» → «№ п/п» для динамических таблиц (2026-08-29)

Роадмап: `docs/superpowers/plans/2026-08-27-mvp-roadmap-plan.md`. Исходный
запрос MVP-документа: «вставка динамических таблиц основного и вспомогательного
оборудования — добавить возможность заменять № серии на № п/п». По коду
`TableColumn` (RichNode `Type="table"`) уже рендерит строку как `i+1` — позицию
строки среди `ctx.series`, никак содержательно не привязанную к понятию
«серия» — единственное, что реально различало «№ серии»/«№ п/п», это ДЕФОЛТНАЯ
ПОДПИСЬ колонки («Серия»). Кастомную подпись «№ п/п» уже можно было ввести
вручную и раньше (см. `TestRenderTableSeriesNoColumn`, ветка с `Label: "№
п/п"`) — не отдельная функция, просто малоизвестная.

Минимальная реализация: новый `TableColumn.Kind = "sequential"` — рендерится
ИДЕНТИЧНО `"series_no"` (то же `i+1`), только дефолтная подпись «№ п/п» вместо
«Серия». Отдельный `kind`, а не просто рекомендация вводить свою подпись у
`series_no` — так пресет «№ п/п (порядковый номер)» появляется прямо в списке
добавления колонки (`renderTableNodeEditor`, `block-editor.ts`), не требуя от
пользователя знать про этот обходной путь. Полезно для ЛЮБОЙ таблицы, где
«Серия» не подходит по смыслу (в т.ч. таблицы оборудования, которые
собираются вручную через `static_table` или через обычную динамическую
таблицу — конкретно «авто-таблица оборудования из method_equipment» НЕ
строилась и не запрашивалась отдельно, это не часть данной доработки).

- `protocol.go`: `tableColumnHeader` += ветка `"sequential"` → «№ п/п» (или
  явный `Label`, как у `series_no`); обе точки рендера тела таблицы
  (`renderTableHTML` ~L461, `renderTableDocx` ~L717) — условие расширено на
  `c.Kind == "series_no" || c.Kind == "sequential"`.
- `results.go`: doc-comment `TableColumn.Kind` расширен.
- Тест: `TestRenderTableSequentialColumn` (`protocol_test.go`) — дефолтный
  заголовок, нумерация 1..N, явный `Label` переопределяет заголовок; тот же
  паттерн, что уже существующий `TestRenderTableSeriesNoColumn`.
- **Живой E2E** (throwaway-метод id=10 — 1 атрибут + таблица с колонками
  `sequential`+атрибут, throwaway-заявка id=1421 с 2 сериями, оба удалены
  после проверки): протокол (HTML) показал заголовок `"№ п/п"` и строки
  `1`/`2` — корректно.
- Backend деплой — обязателен (`protocol.go` меняется), выполнен, health ok.
- Клиент (только десктоп — таблицы протокола настраиваются в конфигураторе
  метода, которого нет на мобильном) — `src/types/lims.ts`
  (`TableColumn.kind`), `src/ui/block-editor.ts` (`renderTableNodeEditor`) —
  см. `sbe-lims/AGENTS.md` (v0.2.27).

## WP4 — created_by/updated_by серий результатов (2026-08-29)

Роадмап: `docs/superpowers/plans/2026-08-27-mvp-roadmap-plan.md`, WP4.
Модель прав уже решена раньше (упрощена — строгий gating не в MVP), реальный
UI редактирования серии уже есть (`renderSeriesEditForm`, WP3a) — оставался
только сам факт «кто/когда менял», тем же паттерном, что уже есть у
`equipment_calibrations.created_by` (`equipment_ext.go`).

- `main.go`: `ALTER TABLE measurement_results ADD COLUMN IF NOT EXISTS
  created_by/updated_by TEXT NOT NULL DEFAULT ''`.
- `results.go`: `MeasurementResult` += `CreatedBy`/`UpdatedBy`; `handleListResults`
  SELECT/scan расширен; `saveResultSeries` += параметр `who string` — INSERT
  пишет `created_by=$9, updated_by=$9`, `ON CONFLICT DO UPDATE` пишет ТОЛЬКО
  `updated_by = EXCLUDED.updated_by` (`created_by` НЕ в SET-списке — при
  конфликте Postgres сохраняет исходное значение колонки, первый автор не
  перезаписывается повторным сохранением). Вызовы: `handleCreateResult` →
  `currentEmail(r)`; `email_ingest.go` → литерал `"email-ingest"` (нет
  реального пользователя, письмо разбирается автоматическим процессом).
- Авто-статистическая строка (`is_statistical_row=true`, `recomputeStatistics`)
  НЕ проходит через `saveResultSeries` — `created_by`/`updated_by` у неё
  остаются пустыми, это ожидаемо (не результат действия человека).
- **Живой E2E** (throwaway-метод id=11, throwaway-заявка id=1422, оба удалены
  после проверки): создание серии от `polishchuk@tn.ru` → `created_by=
  updated_by="polishchuk@tn.ru"`; повторное сохранение ТОЙ ЖЕ серии от
  `nasonova.m@tn.ru` (второй реальный admin-email из `lab_permissions`) →
  `created_by` остался `"polishchuk@tn.ru"`, `updated_by` стал
  `"nasonova.m@tn.ru"` — именно так, как задумано.
- Backend деплой — обязателен (новые колонки + сигнатура функции), выполнен,
  health ok.
- Клиент (только десктоп — `renderSeriesList`, «изменено: `<email>`» под
  названием серии) — см. `sbe-lims/AGENTS.md` (v0.2.28). Мобильный не
  затронут (там нет журнала/списка серий с историей правок, только форма
  ввода).

## WP6 — динамическая нумерация заголовков, путь б (2026-08-29)

Роадмап: `docs/superpowers/plans/2026-08-27-mvp-roadmap-plan.md`, WP6. Развилка
путей (a)/(b) — решение пользователя: путь (б), плейсхолдер номера ВНУТРИ
вручную набранного текста, а не авто-печать `DocumentBlock.Title`. Причина
выбора — путь (a) поменял бы вывод уже настроенных, реально уходящих
заказчикам протоколов в момент деплоя без их ведома; путь (б) opt-in по
конструкции (ничего не меняется, пока плейсхолдер явно не вставлен).

- Новый `InlineNode.Source = "heading_number"` — не системное поле заявки и не
  атрибут метода, структурный счётчик: резолвится в порядковый номер БЛОКА,
  содержащего этот плейсхолдер (не в номер каждого отдельного вхождения) —
  среди блоков, отфильтрованных для текущего вида вывода (`kind`), которые
  ТОЖЕ содержат этот плейсхолдер где-то в себе (блок без плейсхолдера
  пропускается, не сбивая счёт следующих).
- `placeholderCtx` += `headingNumbers map[string]int` (blockID → номер, считает
  `computeHeadingNumbers` один раз на метод, по уже отфильтрованному для
  текущего `kind` списку блоков) и `currentBlockID string` (мутируется перед
  рендером содержимого каждого блока в `protocolHTML`/`protocolDocx` — тот же
  указатель `*placeholderCtx`, общий на весь рендер метода, что и остальные
  поля контекста).
- `resolvePlaceholder` += ветка `Source == "heading_number"` → `headingNumbers[
  currentBlockID]` или пустая строка, если блок не найден (не паникует).
- `blockHasHeadingNumberPlaceholder`/`richNodeHasHeadingNumberPlaceholder` —
  ищут плейсхолдер во ВСЕХ местах, где может быть `InlineNode`: `Children`
  (paragraph/heading), `Items` (bullet_list), `Rows` (static_table) — НЕ в
  `Columns` таблицы данных серий ("table") — там ячейки не редактируются
  текстом (см. `renderTableNodeEditor`), плейсхолдер вставить негде.
- Тесты: `TestComputeHeadingNumbers` (нумерует только блоки с плейсхолдером,
  пропуская остальные без сбоя счёта), `TestResolvePlaceholderHeadingNumber`
  (резолв + пустая строка для неизвестного блока).
- **Живой E2E** (throwaway-метод id=12 — 3 блока: заголовок с плейсхолдером,
  абзац БЕЗ плейсхолдера, второй заголовок с плейсхолдером; throwaway-заявка
  id=1423, оба удалены после проверки): протокол показал `"Раздел 1. Общая
  информация"` / `"Просто текст без плейсхолдера"` (без номера, как и должно)
  / `"Раздел 2. Результаты"` — средний блок не сбил счёт следующего.
- Backend деплой — обязателен (`protocol.go` меняется), выполнен, health ok.
- Уже существующие методы (ГГ/ГВ/РП и т.д.) НЕ используют этот плейсхолдер —
  их протоколы гарантированно не меняются этим деплоем (сам механизм активен
  только там, где плейсхолдер явно вставлен).
- Клиент (только десктоп — `block-editor.ts` `PlaceholderPickerModal`,
  `types/lims.ts`) — см. `sbe-lims/AGENTS.md` (v0.2.29). Мобильный не
  затронут (нет редактора блоков представления).

## Аудит истории email-приёма + фикс легаси-формата и "method2" (2026-08-29)

После включения WP7 пользователь попросил сверить БД на предмет отсутствующих
данных (см. `audit_missing_data.js`/`.csv`, скрипт разово прогнан локально,
не в репозитории) — нашлось: 297 из 469 completed-заявок вообще без единой
серии результатов, плюс сотни нерасчитанных расчётных/агрегатных полей.
Причина оказалась куда крупнее одного пропущенного формула — при разборе
`email_ingest_processed` (2731 обработанных писем за всю историю):

| Причина ошибки | Кол-во |
|---|---:|
| `unknown type ""` (нет поля `type`) | 1278 |
| `unknown method "method2"` | 585 |
| `no JSON object found in body` | 137 |
| `missing ID field` | 14 |

Успешных всего 716 из 2731 — **исторически терялось больше писем, чем
применялось**.

**1. `unknown type ""` (1278 писем) — легаси-формат ДО появления служебных
атрибутов.** Подтверждено пользователем: "заявка+результат в одном письме"
никогда не было — тип и метод определялись ИСКЛЮЧИТЕЛЬНО папкой (`LPITrack` —
только заявки, `Comb` — только результаты ГГ, `Flam` — только результаты ГВ,
`FlamProp` — только результаты РП); поля `type`/`method` появились только в
этом году, с началом работы над новой версией. Раньше `processMessage` требовал
`type` строго `"application"`/`"result"`, иначе — `error`.

- `email_ingest.go`: `typ == ""` → `legacyTypeForFolder(folder)` (LPITrack→
  application, остальные→result); для `result` — `payload["method"]` жёстко
  перезаписывается по `legacyFolderMethodKey` (папка авторитетнее любого поля
  в письме для этой ветки); для `application` без `payload["method"]` —
  `legacyMethodKeyFromAimIndicator` (подстрочный поиск "горюч"/"воспламен"/
  "распростран" в свободном тексте `aim_indicator`, который есть даже в самых
  старых письмах).
- Важная деталь: канонизация имён полей (`canonicalFieldNames["Comb_lenth_1"]
  = "comb_length_1"`, `knownRawFields["aim_indicator"]`) уже была в коде до
  этого фикса — легаси-формат просто никогда до неё не доходил, отсекаясь на
  диспетчере по `type` раньше.
- Тесты: `TestLegacyTypeForFolder`, `TestLegacyFolderMethodKey`,
  `TestLegacyMethodKeyFromAimIndicator`.
- **Живой E2E на реальном историческом письме** (`fetch-mail -folder=Comb
  -id=123`, external_id=123, заявка 939 "Русхимсеть, Китай" — ОДНА из 297
  найденных в аудите без единой серии): применилось, создало серию 1 с
  ПОЛНЫМИ данными (`mass_before/mass_after/mass_loss`, `comb_length_1..4`,
  `average_comb_length=100` — посчиталось верно формулой, `combustion_time`,
  `burning_drops`, фото загрузилось в S3 через rclone). Агрегатные поля,
  зависящие от НОВЫХ полей инструментальной телеметрии (`combustibility_group`
  и т.п. — старое письмо их физически не содержит), ожидаемо не досчитались —
  это не регрессия, просто у старых писем меньше данных, чем у новых.

**2. `unknown method "method2"` (585 писем, из них 572 — результаты).** Не
многометодная заявка (как я сперва предположил по `aim_indicator`, где
перечислены сразу 3 цели) — пользователь не подтверждал эту гипотезу, а
прямая проверка показала: `method2` = ГВ (метод id=2), просто отсутствовал в
`LAB_MAIL_METHOD_MAP` (`{"method1":1,"method3":3}`, метод2 никогда не
добавляли). Исправлено — значение обновлено через штатный канал
(`app_env_pending`) на `{"method1":1,"method2":2,"method3":3}`.

- **Живой E2E**: `fetch-mail -folder=Flam -id=502` (заявка 1201, метод ГВ,
  тоже одна из 297 без серий) — применилось 8 писем-результатов, создало
  серии 2–9 корректно.

**3. Побочный фикс — деплой был заблокирован недоступностью
downloads.rclone.org.** При деплое фикса `email_ingest.go` сборка `lab`-образа
упала на шаге установки `rclone` (`wget ... downloads.rclone.org`, exit code
4 — таймаут соединения, подтверждено даже с самого хоста, не только из
Docker-сборки). `docker compose up -d --build` при этом НЕ упал с ошибкой —
молча продолжил работать со СТАРЫМ образом (без фикса), что едва не привело к
ложному выводу "задеплоено, но не работает". Заодно нашли и структурную
причину — `RUN wget rclone` стоял ПОСЛЕ `COPY --from=build /mailers-lab` в
`Dockerfile`, поэтому любое изменение Go-кода инвалидировало кэш этого слоя и
заставляло качать rclone заново при КАЖДОМ деплое, даже не касающемся
S3/rclone. Исправлено: (1) переставили RUN-шаг ДО COPY бинарника — теперь
переустанавливается только если меняется сама команда/базовый образ; (2)
источник rclone — GitHub releases с закреплённой версией (v1.75.0) вместо
`downloads.rclone.org/.../rclone-current-...` (тот конкретно был недоступен с
этого VDS в момент фикса, GitHub — доступен). Пересборка после этого прошла
чисто.

**Массовый повторный разбор — ВЫПОЛНЕН (2026-08-29, по прямому запросу
пользователя «сделай бэкап БД и делай пакетами»).** Перед началом — свежий
ручной `pg_dump` БД `lab` (серверный каталог бэкапов, `lab_manual_..._pre_batch_
reprocess.sql.gz`, 47 МБ — старый ежедневный `backup.sh` бэкапит другую БД,
см. WP7 выше). Два разных метода по папкам:

- **Comb + Flam** (604 уникальных `external_id` суммарно, включая
  `method2`-письма из Flam) — точечно, по одному, через `fetch-mail
  -folder=X -id=Y` (тот же путь, что и постоянный воркер, дедуп не мешает —
  просто обновляет запись). Скрипт `reprocess_batch.sh` на сервере, батчами
  по 10–50 с проверкой лога между батчами (`reprocess_log.txt`) — ни одной
  ошибки/обрыва соединения за весь прогон. Один email (Comb, external_id=178)
  не нашёлся точечным поиском (та же причина, что ниже) — обработан вторым
  способом.
- **LPITrack** (284 заявки) — точечный поиск по подстроке НЕ находил письма
  вовсе (0 кандидатов даже при поиске по полному `ID` вида
  `LPIZAYAVKINAPRO-121`) — вероятная причина: IMAP `SEARCH BODY` ищет по
  СЫРОМУ (не декодированному) телу письма, а мягкие переносы строк
  quoted-printable-кодирования (`=\r\n`) могут разрывать искомую подстроку
  ровно посередине — разный порог обрыва в каждом письме, надёжной короткой
  подстроки не существует. Вместо точечного поиска — очистка dedup-записей
  (`DELETE FROM email_ingest_processed WHERE folder='LPITrack' AND
  (error='unknown type ""' OR error LIKE '%method2%')`) + `docker compose
  restart lab` (воркер стартует новый цикл сразу при старте) — полный проход
  по всей папке (647 писем) занял меньше минуты, ни одной ошибки соединения.
  Тела скачиваются ТОЛЬКО для писем без записи в дедупе (см. `processFolder`
  выше) — уже обработанные (успешно или по другим, нетронутым причинам)
  пропускаются мгновенно. Тот же подход применён и к одиночному "Comb"-
  исключению (178).
  **С 2026-11-19 одной очистки дедупа мало:** чтение идёт с курсора UID, и
  рестарт продолжит с него. К процедуре обязателен
  `DELETE FROM email_ingest_cursor WHERE folder='LPITrack'` — иначе «0
  обработанных» без единой ошибки (тихие нули).
- **Итог**: +74 новые заявки чистым приростом (490 → 564, за вычетом
  собственных throwaway-тестов сессии). Обе целевые причины ошибок
  (`unknown type ""`, `method2`) — теперь 0 записей во всей истории.
  Оставшиеся ~79 писем LPITrack (`no JSON object found`/`unknown method ""`/
  `"method4"`) — НЕ трогали, отдельные причины, не входили в scope этого
  фикса.
- Все новые заявки без ЕКН (59 шт., та же логика, что WP7) мигрированы в
  проект «EML» тем же ручным `UPDATE`, что раньше.
- **Повторный прогон аудита** (`audit_missing_data.js`, см. WP7 выше) —
  «завершённая заявка без единой серии» упало с 297 до **32** (в основном
  заявки 2025 года, до начала работы этой версии программы — вероятно
  результат никогда не приходил отдельным письмом в принципе, не проверялось
  подробно). Полный CSV — `C:\Obsidian\mailers\audit_missing_data_2026-08-29.csv`
  (перезаписан).

## WP7 — email-приём включён на проде; проект по умолчанию для писем без ЕКН (2026-08-29)

**Первое: сам WP7 (финальная валидация email-приёма).** Пользователь включил
постоянный воркер приёма почты (`LAB_MAIL_ENABLED=true`) через настройки
плагина (ЦУП-канал `env_admin.go`/`secret-applier.sh`) — первый цикл (после
пары попыток, пока пароль/enabled реально не применились — см. ниже) обработал
реальный бэклог: 21 новая заявка (id 1424–1444) из папок LPITrack, включая
одну кратковременную обрывающуюся IMAP-сессию (`connection closed` на 3
папках, не повторилась на следующих циклах — транзиентная сетевая проблема,
не баг). Протокол одной из свежесозданных заявок (1424) собрался корректно
(3474 байта HTML) — подтверждает, что цепочка «письмо → заявка → протокол»
работает без ручного вмешательства на реальных данных. **Перед всем этим
вручную снят бэкап БД `lab`** (`pg_dump` → серверный каталог бэкапов,
`lab_manual_*.sql.gz`) — существующий `backup.sh`/cron бэкапит СОВСЕМ ДРУГУЮ
базу (`mailers`, не `lab`) — на проде для `lab` до этого момента вообще не
было автоматического бэкапа, стоит иметь в виду отдельно от этой задачи.

Отдельно найдена и объяснена (не баг) причина жалобы «переключатель приёма
почты уходит в неактивное состояние после сохранения»: `app_env_pending`
применяется хост-cron раз в минуту (`secret-applier.sh`), настройки в плагине
отображают факт `set`/`pending` из БД, а не мгновенное состояние — после
сохранения смотреть статус нужно спустя ~1 минуту, а не сразу.

**Второе: проект по умолчанию для писем без ЕКН (прямой запрос
пользователя после включения приёма).** `applyApplicationEmail` уже применял
правило «ЕКН как проект» (`ensureEknProject`) — но только когда в письме
ЕКН указан; без него `project_id` оставался `NULL`. Добавлен настраиваемый
проект по умолчанию для ЭТОГО случая (не меняет правило «ЕКН как проект» —
оно приоритетнее, срабатывает первым):

- `requests.go`: `ensureEknProject` теперь тонкая обёртка над новым
  `ensureProjectByCode(ctx, tx, code string, isEkn bool)` (общий find-or-create
  по `projects.code`, `isEkn` контролирует флаг `is_ekn` — `false` для
  проекта по умолчанию, он не является автосозданным ЕКН-проектом).
- `email_ingest.go`: `emailIngestConfig` += `defaultProjectCode string`
  (из `LAB_MAIL_DEFAULT_PROJECT_CODE`, опционально — пусто = старое
  поведение). `applyApplicationEmail` — `else if cfg.defaultProjectCode != ""`
  ветка после проверки ЕКН.
- `sbe-core/auth-service/env_admin.go`: `allowedAppEnvKeys["lab"]` +=
  `LAB_MAIL_DEFAULT_PROJECT_CODE` (белый список — без этого ЦУП отклонил бы
  ключ), `TestAllowedAppEnvKeysLabWhitelist` обновлён.
- Значение `EML` применено через штатный канал (`app_env_pending`, тот же
  секретный/несекретный канал, что и остальные `LAB_MAIL_*`) — проект `EML`
  уже существовал (`projects.id=2`, `name="Заявки из почты"`, заведён раньше
  пользователем вручную) — `ensureProjectByCode` нашёл его по `code`, не
  создал дубликат.
- **Ручная миграция (по прямому запросу «перенеси все новые принятые заявки
  в указанный проект»)**: `UPDATE requests SET project_id=2 WHERE
  external_id != '' AND project_id IS NULL` — затронуло 13 заявок (все из
  сегодняшнего первого цикла приёма, без ЕКН в письме); после — 0 заявок
  почтового приёма без проекта.
- `go build`/`go vet`/`go test` (оба модуля — `lab-service` и
  `sbe-core/auth-service`) — чисто. Backend деплой обязателен (оба сервиса),
  выполнен, health ok у обоих.
- Клиент (только десктоп, `settings-tab.ts` — новое поле «Проект по
  умолчанию (без ЕКН)» в разделе почтовых настроек) — см.
  `sbe-lims/AGENTS.md` (v0.3.0). Мобильный не затронут.

## Фикс: легенда графика с несколькими сериями (2026-08-29)

Живая жалоба пользователя: на графике `kind="timeseries"` (например, «Температура
дымовых газов и скорость нарастания», метод ГГ) при НЕСКОЛЬКИХ сериях
эксперимента с сырой кривой прибора (`smoke_temp_curve` и т.п.) каждая серия
рисует свою кривую того же канала — `buildChartSeriesFromTimeseries` давал
ВСЕМ кривым одного канала ОДНУ И ТУ ЖЕ подпись легенды (`label` из
`timeseries_series`-конфига, без разбивки по сериям) — на графике кривые
неразличимы, кроме как по цвету без объяснения, какая есть какая.

- `results.go`: новый `loadSeriesValuesWithSeriesNum` + тип `seriesValuesRow
  {SeriesNum int; Values map[string]any}` — параллельно существующему
  `loadSeriesValues` (НЕ замена — та используется в 5+ местах, где
  `series_num` не нужен, менять её сигнатуру ради одного вызывающего было бы
  лишним риском регрессии).
- `charts.go`: `buildChartSeries`/`buildChartSeriesFromTimeseries` теперь
  принимают `[]seriesValuesRow` вместо `[]map[string]any`. При >1 серии в
  `buildChartSeriesFromTimeseries` подпись каждой кривой дополняется номером
  серии (`"Канал 1 (серия 2)"`); при ровно одной серии — без изменений (не
  загромождать легенду, если различать нечего).
- `protocol.go`: `placeholderCtx` += параллельное поле `seriesNums []int`
  (тот же принцип, что уже есть у `photoBefore`/`photoAfter` — тот же индекс
  = та же серия), заполняется вместе с `series` в один проход (без лишнего
  запроса к БД). Новый `seriesValuesRowsFromCtx(ctx)` — сборка `[]
  seriesValuesRow` для графика внутри блока протокола
  (`renderBlockChartHTML`).
- Тесты: `TestBuildChartSeriesFromTimeseriesMultiSeriesLabels` (2 серии → 2
  разные подписи), `TestBuildChartSeriesFromTimeseriesSingleSeriesNoSuffix`
  (1 серия → подпись БЕЗ номера, защита от регрессии «стало добавлять номер
  всегда»); остальные существующие тесты `charts_test.go` адаптированы под
  новую сигнатуру (`[]seriesValuesRow` вместо `[]map[string]any]`), поведение
  не менялось.
- **Живой E2E**: запрос протокола реальной заявки 1339 (метод ГГ, 3 серии с
  `smoke_temp_curve`, реальный chart_config `smoke_temp_chart`) —
  HTML отдался без ошибок, изображение графика встроено, заголовок графика
  на месте.
- `go build`/`go vet`/`go test` — чисто. Backend деплой обязателен
  (`charts.go`/`results.go`/`protocol.go`), выполнен, health ok.
- Клиент не менялся — легенда целиком формируется на сервере (текст впечатан
  в PNG).

## Системные поля формы испытателя — per-series, не per-request (WP3b, 2026-08-28)

Спека/план: `docs/superpowers/specs/2026-08-28-sbe-lims-system-fields-per-series-design.md` +
`-plan.md`. Правило из роадмапа: «при добавлении 2-й и последующих серий: если
в тот же календарный день — только атрибуты метода; если в другой день —
снова спросить системные (дата/условия среды)».

**Находка при брейнсторме**: report_date/samples_in_date/exp_date/amb_temp/
amb_pres/amb_moist хранились как 6 колонок `requests` — ОДНО значение на всю
заявку. Если серии реально выполняются в разные дни с разными условиями
среды, эта модель не может сохранить историю: второй день перезаписывал бы
значения первого безвозвратно. Решение пользователя — нужна реальная per-day
история, хранится как обычные ключи внутри `measurement_results.values` (не
новые колонки, как у `photo_before`/`photo_after`) — побочный эффект: формулы
метода теперь МОГУТ ссылаться на `amb_temp`/`amb_pres` и т.п. как на обычный
параметр `values`, раньше это было невозможно.

- `handleCreateResult` (`results.go`) — 6 полей запроса (`report_date` и т.д.,
  без изменений в теле POST — клиент шлёт их теми же именами, что и раньше)
  теперь кладутся ПРЯМО в `req.Values` (пустая строка — не трогать) ДО вызова
  `saveResultSeries`, вместо отдельного `updateRequestSystemFields` (UPDATE
  `requests.*`) — функция удалена, requests-колонки больше не пишутся отсюда.
- `email_ingest.go` — та же логика: `applyRequestSystemFields` (писала все 7
  системных полей в requests.*) сужена до `resolveInventorFromEmail` (ТОЛЬКО
  "inventor" → `inventor_id` — единственное системное поле, которое остаётся
  per-request, не меняется день ото дня); остальные 6 идут через
  `setIfMeaningful(values, key, v)`, как обычный атрибут результата письма.
- **requests-колонки НЕ удалены** — остаются fallback-источником для
  протокола (см. ниже) и для доминиграционных данных/заявок без серий.
- **Одноразовый идемпотентный backfill** (список `stmts` в `main.go`, 6 почти
  идентичных `UPDATE ... WHERE NOT (values ? '<key>')`) — копирует текущее
  `requests.<col>` в `values` ПОСЛЕДНЕЙ по `series_num` серии каждой
  заявки+метода, только там, где такого ключа ещё нет. Безопасно гонять на
  каждом старте (сходится к no-op после первого успешного прогона).
- `resolveSystemPlaceholder` (`protocol.go`) — одиночный плейсхолдер вне
  таблицы результатов (например «Выписка из протокола от {report_date}»)
  теперь резолвится через новый `seriesSystemField(ctx.series, key, fallback)`
  — идёт от ПОСЛЕДНЕЙ серии к первой, берёт первое непустое значение (не
  обязательно из последней — у неё поле могло быть скрыто формой как "тот же
  день"), фоллбэк — `ctx.req.<Col>` (домиграционные данные).
- Тест: `protocol_test.go` `TestResolveSystemPlaceholderPerSeriesFallback` —
  значение из более ранней серии находится, даже когда последняя его не
  содержит; существующий `TestResolveSystemPlaceholder` не тронут (проверяет
  чистый фоллбэк-путь, серии без этих ключей вообще).
- **Живой E2E** (throwaway-заявки, удалены после проверки):
  1. Реальная заявка 287/2026 (id=1378) — backfill подтверждён: последняя
     (3-я) серия получила все 6 значений из requests.* в values, сами
     requests-колонки не изменились.
  2. Новая заявка без серий → `POST .../results` с системными полями →
     попали в values серии, requests.* заявки остались пустыми.
  3. Заявка с 2 сериями (у 1-й — `exp_date`/др., у 2-й, "того же дня", —
     НЕТ) → одиночный плейсхолдер `{report_date}` (шаблон "excerpt", у метода
     ГГ есть блок с ним, `show_in_excerpt=true`) корректно взял значение из
     СЕРИИ 1, хотя серия 2 — последняя.

Мобильный клиент (показ/скрытие полей по дню) — см. `sbe-lims-mobile/AGENTS.md`,
запись v0.1.10.

## Навигация по сериям — мобильный ввод, десктоп просмотр/правка (WP3a, 2026-08-28)

См. `docs/superpowers/specs/2026-08-28-sbe-lims-series-navigation-design.md` +
`-plan.md`. Создание серий — только с мобильного (`sbe-lims-mobile`); десктоп —
просмотр и правка уже введённых данных, без создания (код/эндпоинт создания не
удалялись, просто не рендерятся в UI — решение пользователя, можно будет
вернуть кнопку позже).

- Новый `DELETE /requests/{id}/results/{series}` (`handleDeleteResultSeries`,
  `results.go`) — удаляет серию, сдвигает `series_num` всех последующих
  серий этого метода на −1 (в транзакции), затем пересчитывает статистику и
  агрегированные формулы (тот же путь, что после обычного сохранения).
  Правка существующей серии — БЕЗ нового эндпоинта: уже работающий upsert
  (`ON CONFLICT ... DO UPDATE`) в `saveResultSeries`, клиент просто передаёт
  `series_num` существующей серии вместо 0/omitted.
- Живой E2E (см. также раздел бага выше — тот же тестовый прогон): 3 серии
  → удалить среднюю (2) → серия 3 корректно стала серией 2, серия 1 не
  тронута, статистика пересчитана верно; правка существующей серии на месте
  (не создаёт новую строку); удаление несуществующей серии → 404, понятная
  ошибка. Тестовые данные удалены, продакшн (317+ реальных заявок) не тронут.

## Калибровочная кривая метода РП (WP1, 2026-08-28)

См. `docs/superpowers/specs/2026-08-28-sbe-lims-calibration-curve-design.md` +
`docs/superpowers/plans/2026-08-28-sbe-lims-calibration-curve-plan.md`. Метод РП
фиксирует НЕСКОЛЬКО калибровочных точек (расстояние→тепловой поток), а не одно
число — нужна интерполяция, зависящая от того, какое КОНКРЕТНОЕ оборудование
использовано (может быть несколько установок метода, каждая со своей кривой).

- **Находка при разборе**: `interpolate(x, xs, ys)` (кусочно-линейная,
  продолжение по касательной за пределами диапазона) УЖЕ была реализована и
  протестирована в `dsl.go` (замена legacy `frm00020`) — не писалась заново,
  только подключена к данным.
- `calibration_attributes` — новый `data_type="curve"`: значение в
  `equipment_calibrations.values[attr_id]` — массив `[{x,y},...]` вместо
  скаляра. Сервер не валидирует `data_type` (как и раньше — свободная строка),
  вся логика — в `calibration_curve.go` при чтении.
- `measurement_results.equipment_id` (новая nullable-колонка, `main.go`) — на
  каком экземпляре оборудования сделано измерение. Общая доработка
  traceability для ЛЮБОГО метода (не только РП) — обязательна, только если у
  метода несколько единиц `method_equipment.role='main'`; при ровно одной
  сервер резолвит её сам (`resolveSingleMainEquipment`).
- **`calibration_curve.go`** (новый файл): `injectCalibrationCurves` (вызов из
  `applyFormulas` до цикла формул) — для каждого `calibration_attributes`
  атрибута с `data_type="curve"` резолвит оборудование (explicit
  `equipment_id` серии, либо единственное основное) → дату испытания
  (`requests.exp_date`, fallback `time.Now()`) → последнюю калибровку этого
  `equipment_id`+`method_id` на эту дату (`resolveEquipmentCalibrationCurve`)
  → кладёт `{attr_id}_xs`/`{attr_id}_ys` (`[]any`, совместимо с
  `dsl.go toFloatSlice`) в `FormulaEnv.Params`. **Best-effort** — если
  резолв не удался (оборудование неоднозначно, калибровки нет), просто не
  подставляет параметры; формула, если использует `interpolate`, падает со
  своей обычной ошибкой "параметр не найден" (тот же путь, что у любого
  другого отсутствующего параметра) — не блокирует остальной проход.
  `isMainEquipmentOfMethod` — валидация explicit `equipment_id` из
  `POST .../results` (400, если оборудование не «Основное» этого метода).
  `parseCalibrationCurve` — чистая функция (без БД), вынесена отдельно для
  юнит-тестов (`calibration_curve_test.go`): резолв точек по дате/юнит-тесты
  на БД не пишутся (в проекте нет мок-инфраструктуры, см. «Статистика ошибок»
  ниже) — только чистая логика парсинга + инъекция в `FormulaEnv`.
- **Сигнатуры изменены**: `saveResultSeries` (+`equipmentID int64`, между
  `inventorID` и `seriesNum`) и `applyFormulas` (+`requestID, equipmentID
  int64`) — оба вызывающих места (`handleCreateResult`, `handleCalculateSeries`
  recalculate-хендлер, `email_ingest.go` с `equipmentID=0`) обновлены.
  `MeasurementResult`/`handleListResults` — новое поле `equipment_id` в ответе.
- **График калибровочной кривой** (`charts.go handleCalibrationCurveChart`) —
  `GET /equipment/{id}/calibrations/{calibration_id}/curve-chart/{attr_id}` →
  PNG. Сознательное упрощение относительно исходного плана («новый источник
  для ChartConfig») — график для `data_type="curve"` не требует отдельной
  настройки (в отличие от `chart_configs` метода): сама природа атрибута уже
  достаточна, переиспользует `renderChart()` напрямую, без `ChartConfig`-
  абстракции (YAGNI — конфигурировать нечего, форма графика всегда одна и та
  же: линия по точкам одного атрибута).
- **`GET /api/lab/method-equipment`** (новый, `equipment_ext.go`
  `handleListAllMethodEquipment`) — вся таблица `method_equipment` одним
  запросом (по образцу уже существующего `/equipment-links`): клиенту нужно
  узнать число единиц "Основного" оборудования КОНКРЕТНОГО метода (показывать
  ли селектор в форме результатов), обратное направление уже существующему
  `GET /equipment/{id}/methods`.
- Клиенты (десктоп `sbe-lims` v0.2.19→далее без версии, чисто в рамках этой
  же сессии; мобильный `sbe-lims-mobile` v0.1.6): таблица точек x→y вместо
  одного поля для `data_type="curve"` (форма калибровки), `<select>`
  «Оборудование» в форме результатов (только когда > 1 основной единицы).
- `gofmt -w`, `go build ./...`, `go vet ./...`, `go test ./...` — чисто.
  Задеплоено на VDS. **Живой E2E** (тестовые equipment/calibrations/request,
  удалены после проверки, метод РП восстановлен к исходному конфигу):
  2 тестовые установки с РАЗНЫМИ калибровочными кривыми (0,0)-(10,100)-(20,200)
  и (0,0)-(10,50)-(20,300), один и тот же вход (x=15) → результаты 150 и 175
  (ручной расчёт совпал) — подтверждает, что резолв калибровки реально
  привязан к конкретному оборудованию серии, не к первой попавшейся записи.
  Отдельно проверены: PNG-график кривой (корректная прямая линия на
  изображении), ошибка при неоднозначном оборудовании (formula: параметр не
  найден — понятная, не падение сервера), отказ при `equipment_id`, не
  являющемся "Основным" этого метода (400).

## S3 (rclone)

- Бакет `sbe-doc`, remote `firstvds_doc` из env (`S3_ENDPOINT`/`S3_ACCESS_KEY`/`S3_SECRET_KEY`).
- Ключи: `lab/{uuid}/main-{name}`.
- НЕ использовать `mailers-backup` (ротация 7 дней).
- История aws-sdk-go-v2 → rclone — см. documents-service/AGENTS.md (SDK вешал сервер).

## Конфиг (env)

`DATABASE_URL`, `PORT`, `JWT_SECRET`, `LAB_APP_ID` (default `lab`), `LAB_APP_NAME`,
`LAB_OWNER_EMAIL`, `LAB_SERVICE_SECRET`, `AUTH_SERVICE_URL`,
`S3_ENDPOINT`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_BUCKET` (default `sbe-doc`).
Email-ingestion (см. раздел выше, все опциональны — без них воркер не стартует):
`LAB_MAIL_ENABLED`, `LAB_MAIL_IMAP_SERVER`, `LAB_MAIL_LOGIN`, `LAB_MAIL_PASSWORD`,
`LAB_MAIL_POLL_INTERVAL_SECONDS`, `LAB_MAIL_METHOD_MAP`.
**2026-08-26**: эти 6 переменных теперь меняются через настройки sbe-lims (раздел
«Приём результатов по email», admin) — не только ручной правкой `.env` на сервере.
Механизм общий для всего проекта (`sbe-core/auth-service`, `env_admin.go` +
`app_env_pending`) — см. `sbe-core/auth-service/AGENTS.md`. Загружаются процессом
только при старте (`loadEmailIngestConfig`, вызывается один раз) — после смены
через UI сервис автоматически пересоздаётся хост-скриптом, ручной рестарт не нужен.

## Сборка / проверка

```
docker compose up -d --build lab        # на сервере
docker compose logs lab --tail 20
docker compose exec lab wget -qO- http://localhost:3000/api/lab/health   # внутренняя проверка
```

## История

### 2026-12-22 (вечер, 3) — приём почты переведён на `INBOX`; письма без JSON заявки пропускаются

- **Почтовый канал — запасной** (прямое уточнение пользователя 22.12): письма
  сюда приходят крайне редко, путь — для подачи заявок теми, у кого нет доступа
  к ресурсам СБЕ. Новых мониторингов/сложных фич под редкий поток не делаем.
- **Ящик `fire-lab@logic-team.pro` ограничен по настройкам** (папок/фильтров
  нет): вся почта по умолчанию попадает в `INBOX`. Поэтому рабочая папка приёма —
  `INBOX` (`emailIngestFolders = []string{"INBOX"}` в `email_ingest.go`), без
  нового env/UI-поля — минимально и обратимо (прежняя папка больше не
  используется).
- **Легаси-заявки в `INBOX`:** `legacyTypeForFolder("INBOX")` теперь возвращает
  `"application"` (как `LPITrack`) — письма трекера без поля `type` разбираются
  как заявки, метод по-прежнему из `aim_indicator`; явный `type` в письме
  приоритетнее.
- **Письма без JSON заявки в теле** (служебные письма, почта других
  корреспондентов): `classifyIngestMessage` возвращает `typ="skipped"`,
  `processMessage` пишет одну строку лога
  `email ingest: INBOX: uid=N пропущено (нет JSON заявки в теле)` и фиксирует
  строку в `email_ingest_processed` (`email_type='skipped'`, `error=''`,
  `request_id=NULL`). Заявка/объект/pending не создаются, ошибка не пишется,
  курсор уходит вперёд (письмо не перечитывается каждый цикл). Записи с JSON,
  но без `ID`/неизвестным методом по-прежнему дают понятные error-строки в
  `email_ingest_processed` (мусорных заявок не создают).
- **Тесты:** `TestEmailIngestPollsOnlyInbox` (папка ровно `INBOX`),
  `TestLegacyTypeForFolder` (`INBOX` → `application`),
  `TestClassifyIngestMessageSkipsNonJSON` (не-JSON → `skipped` без ошибки;
  легаси-заявка в `INBOX` → `application` + метод из `aim_indicator`). До фикса
  красные, после — зелёные; `gofmt -l` затронутых файлов пуст,
  `go vet ./...`, `go test -count=1 ./...` — 0.
- **Коммит/выкладка:** коммит `ee1ff7d` (ветка `backend`, запушен). Бэкап
  исходников `/opt/mailers/lab-service.bak-inbox-20261222`; тег отката
  `mailers-lab:pre-inbox-20261222` (прежний образ `304525c046ff…`); новый образ
  `ecb438e976b1…`; `docker compose build lab` (EXIT 0) и
  `up -d --force-recreate --no-deps lab` 22.12 14:13 UTC; `Created
  2026-12-22T14:13:35Z`, `Restarts=0`, health `{"status":"ok"}`, `/sync/pull` без
  ключа 401, env `LAB_MAIL_IMAP_SERVER=logic-team.pro`/
  `LAB_MAIL_DEFAULT_PROJECT_CODE=EML`/`LAB_MAIL_ENABLED=true` сохранены, в логе
  `email ingest: enabled, polling logic-team.pro every 2m0s, folders=[INBOX]`.
- **Факт на реальном INBOX (14:13:36 UTC):** в ящике одно служебное письмо
  (`uid=1`, `root@epyur.fvds.ru`, «SBE mailbox check», 07.12 19:00 UTC; писем-заявок
  нет). Лог: `INBOX: uid=1 пропущено (нет JSON заявки в теле)` и
  `INBOX uid 0→1 (диапазон 1..1, писем 1, новых 1)`. БД: `email_ingest_cursor`
  `INBOX | uid_validity=1796665039 | last_uid=1`; `email_ingest_processed`
  `email_type=skipped`, `error=''`; ошибок INBOX 0, `email_ingest_pending_results`
  0, новых заявок 0. Старая строка курсора `LPITrack | uid_validity=1796665040 |
  last_uid=0` оставлена как есть (не мешает, не удалялась). Дедуп по
  `Message-ID`/`external_id` общий — старые 670 записей `LPITrack` не конфликтуют
  с новыми письмами INBOX.
- Примечание: текст настроек плагина sbe-lims (подсказка тумблера «опрос папки
  LPITrack») остаётся прежним — правка только backend, версия плагина не
  поднималась и не выкладывалась.

### 2026-12-22 (вечер, 2) — курсор IMAP: сброс при смене UIDVALIDITY на пустой папке; вход в ящик восстановлен

**Баг курсора (найден при первом успешном входе в `fire-lab@logic-team.pro`).**
- После переезда на `logic-team.pro` и создания верхнеуровневой папки `LPITrack`
  (пуста: `UIDNEXT=1`, `UIDVALIDITY=1796665040`) первый цикл записал в
  `email_ingest_cursor` новую `uid_validity=1796665040`, но **старый `last_uid=677`**
  от прежнего ящика (`1746279015`, 677). Причина: в `processFolder`
  `nextIngestBatch` обнуляет `lastUID` только в своей локальной копии, а при
  пустой папке (`ok=false`) `processFolder` сохранял внешний `lastUID` (677).
  Последствие: первое письмо с UID 1 молча пропускалось бы (`storedValidity ==
  uidValidity`, `lastUID >= maxUID` → `ok=false`).
- **Сброс курсора (операционно, по команде пользователя):** бэкап строки —
  `/tmp/email_ingest_cursor_LPITrack.bak-20261222-1356.txt` (54 B,
  sha256 `a4a7d10aa1c068f75d4833d61f23d432b7a2da0d15b57b77b4310b0635e6b493`,
  локальная копия — `%TEMP%\opencode\email_ingest_cursor_LPITrack.bak-20261222-1356.txt`),
  содержимое `LPITrack|1796665040|677|2026-12-22 13:53:36.425153+00`;
  `BEGIN; UPDATE email_ingest_cursor SET last_uid=0 WHERE folder='LPITrack'; COMMIT;`
  (`ON_ERROR_STOP=1`) — read-back `uid_validity=1796665040`, `last_uid=0`.
  Цикл 13:55:36 UTC значение не вернул обратно (валидность уже новая).
- **Фикс кода (`email_ingest.go`):** cursor-решение вынесено в чистую функцию
  `planIngestBatch(hasCursor, uidValidity, uidNext, storedValidity, lastUID, batchSize)
  (from, to, ok, cursorLastUID)` — при смене `UIDVALIDITY` обнуляет `lastUID` ДО
  `nextIngestBatch` и возвращает его как `cursorLastUID`; `processFolder` сохраняет
  именно его (в т.ч. в ветке `ok=false` для пустой папки). Остальные ветки
  cursor-логики не менялись.
- **Тест:** `TestPlanIngestBatchValidityChangeEmptyFolderResetsCursor`
  (`email_ingest_test.go`) — смена UIDVALIDITY на пустой папке → в курсор 0;
  повторный пустой цикл; приход первого письма UID 1 → читается `1..1`; смена на
  непустой папке → чтение с 1; обычное продолжение; отсутствие курсора. До фикса
  красный (`получено 677` вместо `0`), после — зелёный. Проверки: `gofmt -l`
  затронутых файлов пуст (`pending_decision.go` — давний, не трогался),
  `go vet ./...`, `go test -count=1 ./...` — 0.
- **Коммит/выкладка:** коммит `1a08eda` (ветка `backend`, запушен). Бэкап исходников
  `/opt/mailers/lab-service.bak-validityfix-20261222`; тег отката
  `mailers-lab:pre-validityfix-20261222` (прежний образ `eb95f0e271f2…`); сборка
  и `docker compose up -d --force-recreate --no-deps lab` 22.12 13:59 UTC (собирался
  только `lab`), новый образ `304525c046ff…`, `Created 2026-12-22T13:59:43Z`,
  `Restarts=0`, health `{"status":"ok"}`, `/api/lab/sync/pull` без ключа 401, env
  `LAB_MAIL_IMAP_SERVER=logic-team.pro`/`LAB_MAIL_DEFAULT_PROJECT_CODE=EML`/
  `LAB_MAIL_ENABLED=true` сохранены, в бинаре есть `planIngestBatch`. После 1–2
  циклов: `email ingest: enabled, polling logic-team.pro every 2m0s,
  folders=[LPITrack]`, вход в Dovecot успешен, ошибок нет, курсор
  `LPITrack | uid_validity=1796665040 | last_uid=0`. Версия плагина не поднималась.

**Текущее состояние IMAP (22.12 ~14:00 UTC).**
- Хост `logic-team.pro` в `.env` исправлен 13:51 UTC (до этого UI сохранил
  `mail.logic-team.pro`, сертификат выписан на `logic-team.pro` — был TLS-fail).
- Пароль `fire-lab@logic-team.pro` применён через UI/secret-applier 13:44 UTC
  (новый хэш в `.env` и контейнере совпадает), `doveadm auth test` — `auth
  succeeded`, IMAP-вход из контейнера проходит (Dovecot: `Login`, TLS).
- Папка `LPITrack` — верхнего уровня, пуста (`messages=0`, `uidnext=1`,
  `uidvalidity=1796665040`); писем за 07.12–22.12 в ящике нет (в `INBOX` одно
  старое письмо от 07.12 19:00 UTC). Доставка/фильтр `lpi@tracker.tn.ru → LPITrack`
  настраивается владельцем почты; `email_ingest_processed` — 670 (max 19.11),
  новых почтовых заявок после 07.12 нет. Первое письмо проверит приём end-to-end.

### 2026-12-22 (вечер) — проверка Telegram failed-10 и `/api/lab/dashboard` (только чтение/доки, код не менялся)

- **Telegram:** `telegram_notify_outbox` на 22.12: `sent` 185, `superseded` 11,
  `failed` 10 (27–30.11, `ECONNREFUSED`/502 прокси; после 30.11 — 89 успешных
  отправок, новых failed 0, последняя 22.12 07:57 UTC). Воркер
  `runTelegramNotifyOnce` выбирает только `status='pending'`; `nextAttemptStatus`
  после `attempts+1 >= 10` ставит `failed` навсегда; фоновой чистки/ретрая
  `failed` нет (осознанно, не баг); `uq_tg_outbox_live` (`pending`/`sent`)
  `failed` не держит. 4 `failed` — `completed` (1647, 1648, 1651, 1663; темы
  /2032 и /10) — **решение пользователя 22.12.2026: оставить как историю, не
  переотправлять**; 6 — `created` (1712–1717, тема /37, заявки уже закрыты
  02–11.12, `completed` отправлены) — тоже не переотправлять.
  Правило «правило позже заявки не досылает задним числом» (запись 01.12) —
  осознанное ограничение (`handlePutTelegramRules` ничего не рассылает);
  **решение пользователя 22.12.2026: доработку не делать, оставить осознанным
  ограничением** (ручных досылок 1685 тоже нет; 1 открытая заявка, 590 закрытых —
  риск спама). Код не менялся.
- **`GET /api/lab/dashboard`:** маршрут `main.go:289`, хендлер `dashboard.go`,
  схема `static/openapi.yaml:1725`; Go-тестов нет; потребителей 0 (проверено
  grep по `sbe-lims`, `sbe-requests`, `sbe-lims-mobile`, `sbe_web_2`,
  `sbe-dashboards`; `sbe-dashboards` берёт `/requests` и `/requests/search`).
  Оставлен зарезервированным/неиспользуемым (не удалять), код не менялся.
  Подробности — `sbe-lims/AGENTS.md`, «Актуализация 22.12.2026».

### 2026-12-22 — устранена гонка `chartFace`; исправлена конфигурация приёма почты (блокер — вход в ящик)

**Гонка `chartFace` (паники 17.12 в отчётах/протоколах).**
- Причина: `charts.go` — глобальный `chartFace font.Face`, создаётся в `init()`;
  в `x/image` `font.Face` не потокобезопасна (общий буфер глифов `sfnt`).
  `renderChart` вызывается одновременно из HTTP (`handleChart`,
  `handleCalibrationCurveChart`, протокол, `handleGetReport`/`handleRegenerateReport`)
  и фоновых воркеров (вложения писем, Telegram). 17.12 в проде 2 паники
  `handleGetReport → reportDocx → renderBlockChartDocx → renderChart → drawText`
  (`sfnt.LoadGlyph`, `index out of range`/`slice bounds out of range`, заявка 1678).
- Правка минимальная: `var chartMu sync.Mutex` в `charts.go`, `Lock`/`defer Unlock`
  в начале `renderChart`; все обращения к `chartFace` (`chartTextWidth`,
  `drawVerticalText`, `drawText`/`drawTextCentered`, через `drawLegendCaption`) —
  только из `renderChart`. Других изменяемых глобальных буферов в `charts.go` нет.
- Тест (сначала красный): `charts_test.go` `TestRenderChartConcurrentSafe` — 16
  горутин × 10 рендеров. До правки локально падал паникой `slice bounds out of
  range [102:91]` в `drawText` (`charts.go:638`), в `golang:1.24` под `-race` —
  data race в `sfnt.LoadGlyph`/`opentype.Face.Glyph`; после правки — зелёный.
- Проверки: `gofmt -l charts.go charts_test.go` пуст (вне области — давний
  `pending_decision.go`), `go vet ./...`, `go test -count=1 ./...` — 0;
  `go test -race -run TestRenderChartConcurrentSafe` в `golang:1.24` — `ok`.
- Выложено 22.12 13:00 MSK (10:00 UTC), коммит `dc85e3a` (ветка `backend`,
  запушен): бэкап исходников — `/opt/mailers/lab-service.bak`, образ
  `eb95f0e271f2…`, тег отката `mailers-lab:pre-chartmu-20261222` (прежний
  `bc64fe603335…`), `docker compose up -d --force-recreate --no-deps lab`
  (остальные контейнеры не пересоздавались), `CREATED 2026-12-22T10:00:12Z`,
  `Restarts=0`, health `{"status":"ok"}`, `/api/lab/sync/pull` без ключа 401,
  `md5` `charts.go` на сервере = `9480f1c271f8886b37b825ac8e566cd6` (локальный),
  паник в логе 0. Версия плагина не поднималась.

**Приём почты — конфигурация исправлена, блокер — аутентификация.**
- Операционные правки Этапа 0 (не код): в `/opt/mailers/.env`
  `LAB_MAIL_IMAP_SERVER=logic-team.pro` (без `:993` — порт добавляет
  `email_ingest.go`), в compose-блок `lab` добавлен
  `LAB_MAIL_DEFAULT_PROJECT_CODE: ${LAB_MAIL_DEFAULT_PROJECT_CODE:-}` (`EML` уже в
  `.env`); контейнер `lab` пересоздан 22.12 09:46 UTC. Ошибка
  `too many colons in address` ушла; в логе `email ingest: enabled, polling
  logic-team.pro every 2m0s, folders=[LPITrack]`.
- Текущий блокер: `email ingest: cycle: login: Authentication failed` для
  `fire-lab@logic-team.pro` (пароль в `.env` не принимает Dovecot); по `doveadm`
  папка `LPITrack` пуста (`messages=0`, `uidnext=1`, `uidvalidity=1796665040`).
  Письма не разбираются, пока владелец почты не проверит пароль/доставку/фильтр.
- Остальные факты состояния 22.12 (долги, бэкапы, числа БД) — в
  `sbe-lims/AGENTS.md`, раздел «Состояние на 2026-12-22».

**Уточнение по долгу п.5 (дата калибровки).** `resolveExperimentDate`
(`calibration_curve.go:98-115`) читает только `requests.exp_date` (2 из 806) и
падает в `time.Now()`, тогда как `values.exp_date` есть у 1849 из 2389 серий, а
`protocol_equipment.go` берёт дату по приоритету `values.exp_date` →
`requests.exp_date` → `created_at`; не исправлялось.

### 2026-12-10 — закрытый проект больше не виден по цепочке предков (`GET /projects`, `sync/pull`)

Живая жалоба: `fireservice@tn.ru` (`viewer` приложения `lab`, ни в одной группе
видимости) видит в дереве проект **PVC MEMBRANE** (id=23, группа 2), хотя заявок
внутри него не видит.

- **Причина — «цепочка предков» в `loadVisibleProjects`.** После фильтра по
  правилу (публичный ∨ владелец ∨ член группы ∨ admin) к списку рекурсивно
  добавлялись предки видимых проектов «чтобы дерево не рвалось». У PVC MEMBRANE
  есть публичные подпроекты-автопроекты по ЕКН (`076332`, `500460`, `614289`,
  `001516` — `group_id IS NULL`), они видимы всем, и каждый тянул в список
  закрытого родителя. Проверено по живой БД: у id=23 `group_id=2`, в
  `group_members` группы 2 — 13 человек, `fireservice@tn.ru` там нет; заявки
  проекта 23 все с `group_id=2`, поэтому «проект виден, заявок нет».
- **Правка (`projects.go`).** Вынесены чистые `projectVisibleFor` /
  `visibleProjectsFor`: проект виден только по СВОЕМУ правилу (публичный,
  владелец, группа, admin) — иерархия доступа не даёт. `parent_id` при этом НЕ
  подменяется: клиент рисует проект с невидимым родителем корневым, а форма
  проекта не отвязывает его от настоящего родителя при сохранении (если бы
  сервер отдавал `parent_id=0`, `PATCH` из формы молча сделал бы проект
  корневым).
- Заодно убран N+1: членство в группах читается ОДНИМ запросом
  (`groupIDsOf`), а не `EXISTS` на каждый проект; справочник проектов —
  `loadAllProjects`. Поведение при сбое базы не изменилось: ошибка идёт наружу,
  а не превращается в пустой список (правило 2026-09-21).
- **Тесты (сначала красные):** `projects_test.go` — посторонний не видит
  закрытого родителя публичного подпроекта (сама жалоба), `parent_id`
  подпроекта остаётся настоящим, участник группы видит проект и подпроект,
  владелец видит свой закрытый проект, публичный проект виден всем.
- **Наследование видимости от основного проекта (второй заход того же дня,
  прямой запрос владельца).** `effectiveProjects` заполняет поле только для
  чтения `effective_group_id`: подпроект без своей группы принимает группу
  ближайшего предка, у которого она задана (23 → 40 → …). Своя группа сильнее
  родительской — иначе публичный `NIOKR_LR` рассекретил бы закрытый `NIOKR_K`
  (группа 5). Цикл в `parent_id` ограничен глубиной и группу не наследует;
  ошибка чтения по-прежнему идёт наружу. `parent_id` не подменяется.
  Тесты: посторонний не видит ни 23, ни его подпроектов; своя группа сильнее
  публичного родителя; цепочка 23 → 40 → 50; владелец; сохранность
  `parent_id`; значения `effective_group_id`; цикл в данных.
- Проверено: `gofmt`, `go build ./...`, `go vet ./...`, `go test -count=1 ./...`
  — чисто. **Выложено 2026-12-10 14:42 и 15:29 MSK** (`scripts/lab_deploy.sh`,
  бэкап `/opt/mailers/lab-service.bak` с прежним `projects.go`): образы
  `fc360b55…` и `bc64fe60…`, контейнер `mailers-lab-1` пересоздан, health
  `{"status":"ok"}`, `/sync/pull` без ключа 401, docs 200, строка
  `effective_group_id` есть в бинаре. Живая проверка под одноразовым токеном:
  `fireservice@tn.ru` — 10 проектов, ни PVC MEMBRANE (id=23), ни его
  подпроектов-ЕКН; `petrova.t@tn.ru` (группа 2) — 15 проектов, 23 на месте, у
  подпроектов `effective_group_id=2` и настоящий `parent_id=23`. Детали, хэши
  статики и откат —
  `sbe_web_2/docs/2026-12-10-sbe-project-visibility-deploy.md`.
- **Клиенты.** `sbe_web_2_requests` 0.1.7 — дерево уже рисовало проект без
  видимого родителя корневым, правок не потребовалось; `sbe-requests` 1.0.11 —
  `renderProjectTree` теперь считает корнем проект, чьего `parent_id` нет в
  кэше (раньше такой проект молча пропадал вместе с фильтром по нему).
  Старый портал `/app/` не трогали: там такое же дерево, последствие — проект с
  закрытым родителем может не отрисоваться, сами заявки видны.

### 2026-12-07 — исходящая почта лаборатории: `fire-lab@logic-team.pro` через локальный exim

Решение владельца: письма лаборатории уходят с собственного ящика
`fire-lab@logic-team.pro`. Через Яндекс это невозможно — чужой домен в
`From` от чужого аккаунта это спуфинг.

- **Транспорт** (compose `lab`): `LAB_SMTP_HOST=host.docker.internal`,
  `LAB_SMTP_PORT=25`, `LAB_SMTP_FROM=fire-lab@logic-team.pro`,
  `LAB_SMTP_SKIP_VERIFY=1` (у exim на 25 самоподписанный сертификат).
  `LAB_LPITRACK_EMAIL` не менялся — это адресат служебных писем, не
  отправитель. `LAB_MAIL_LOGIN/PASSWORD` остаются для IMAP.
- **Найденный блокер:** `exim -bh` показал `250-AUTH PLAIN LOGIN CRAM-MD5`
  (`auth_advertise_hosts = *`), а `sendMailWithAttachment` аутентифицируется,
  если в контейнере есть логин/пароль — а там учётка IMAP другого сервиса
  (`lpitn@yandex.ru`). Попытка AUTH на нашем же сервере — отказ и
  неотправленное письмо.
- **Правка кода:** `outbound_email.go` — `smtpAuthEnabled()`;
  `LAB_SMTP_AUTH=0` отключает AUTH, не задано — прежнее поведение.
  `outbound_email_test.go` — `TestSMTPAuthEnabled` (0 / пусто / 1).
- **Проверено:** `go build ./...`, `go vet ./...`, `go test ./...` в
  `golang:1.24-alpine` — `ok mailers/lab 1.076s`; `docker compose build lab` →
  `sha256:4db336cf…`; `up -d --force-recreate --no-deps lab`; health
  `{"status":"ok"}`; `printenv` — `host.docker.internal`, `25`,
  `fire-lab@logic-team.pro`, `1`, `0`, `lpitn@yandex.ru`. Транспорт из
  контейнера на той же сети (curl без AUTH): exim принял
  `from <fire-lab@logic-team.pro>` и доставил `=> polishchuk@tn.ru
  250 Ok`. Полная запись — `sbe_web_2/docs/2026-12-07-sbe-lab-mail-fire-lab.md`.
- **Не проверено:** заголовки у получателя (spf/dkim/dmarc) и «не в спаме»;
  первое реальное письмо через Go-код.
- Бэкапы: `lab-service/outbound_email.go.bak-mail-20261207-2117`,
  `…test.go.bak-…`, `docker-compose.yml.bak-mail-lab-20261207-2057`.
  Откат — вернуть `LAB_SMTP_*` на Яндекс и пересоздать `lab` (код безвреден
  при пустой `LAB_SMTP_AUTH`).

### 2026-12-07 — развязка приёма (LAB_MAIL_*) и отправки (OUTBOUND_SMTP_*)

`LAB_MAIL_LOGIN/PASSWORD` — это приём почты `lab-service`, их меняет
администратор в настройках плагина ЛИМС (канал `app_env_pending` →
`secret-applier.sh`). До правки их же использовали `auth-service`,
`documents`, `offers` в compose (`SMTP_FROM/USER/PASS`): смена ящика приёма
на `fire-lab@logic-team.pro` сломала бы вход в Обсидиан и коды бота КП.

- В `.env` — `OUTBOUND_SMTP_LOGIN`/`OUTBOUND_SMTP_PASSWORD` (тот же
  `lpitn@yandex.ru`, значения перенесены из `LAB_MAIL_*`); compose этих трёх
  сервисов берёт их.
- `LAB_LPITRACK_EMAIL` — своя переменная (`lpitn@yandex.ru`), а не
  `${LAB_MAIL_LOGIN}`: адресат дубля в LPITrack не должен меняться вместе с
  ящиком приёма.
- **Проверено:** `LAB_MAIL_LOGIN=fire-lab@… docker compose config` — у
  `auth/documents/offers` по-прежнему `lpitn@yandex.ru`, у `lab` — новый
  логин; хэш `SMTP_PASS` в трёх контейнерах = `OUTBOUND_SMTP_PASSWORD`.
  Контейнеры не пересоздавались: значения не изменились.
- Бэкапы `.env.bak-decouple-20261207-2200`,
  `docker-compose.yml.bak-decouple-20261207-2200`.
- **Для приёма на fire-lab:** IMAP-сервер `logic-team.pro` (сертификат
  Dovecot на 993 — SAN `logic-team.pro`, `mail.logic-team.pro` не пройдёт
  проверку), порт 993 зашит; папка `LPITrack` создана, нужен фильтр в панели
  (см. `sbe_web_2/docs/2026-12-07-sbe-lab-mail-fire-lab.md`).

### 2026-12-01 — привязка проекта к уже созданной заявке досылает «Создана»

Живая жалоба: заявку создали без проекта, увидели это, привязали проект (в котором
настроены Telegram-уведомления) — сообщения в канал нет.

- **Причина (не дедуп и не правило — их просто не спрашивали).** `created`
  триггерился РОВНО в трёх местах, и все три — момент создания:
  `handleCreateRequest`, `pushCreate` (`sync.go`), `applyApplicationEmail`
  (`email_ingest.go`). Оба пути ПРАВКИ существующей заявки —
  `handleUpdateRequest` (PATCH, веб) и `pushUpdate` (`sync/push`, плагин
  sbe-requests — именно им привязывают проект) — проект меняли и уведомлений не
  слали вообще. В момент создания проекта не было → правило не резолвилось →
  строки в очереди не появлялось, а потом она не появлялась уже никогда.
- **Живое подтверждение до правки.** Заявки `1683`/`1684`/`1685` (заказ
  `PVC MEMBRANE-515/2026`, создан 2026-11-14 10:11:21, проект привязан в
  10:12/10:16) — у проекта 23 правило на `created` есть, а строк `created` в
  `telegram_notify_outbox` у всех трёх НОЛЬ. Другие под-заявки того же дня
  (516, 517), созданные сразу с проектом, — по строке на каждую. Всего с запуска
  Telegram (2026-10-18) заявок с правилом у проекта но без строки `created` — 7,
  из них «проект привязали правкой» — эти три.
- **Правка.** Одна точка решения на оба пути правки — `telegramEventOnProjectBind`
  (`telegram_notify.go`) + `triggerTelegramProjectBind`; вызовы после успешного
  коммита в `handleUpdateRequest` (`requests.go`) и `pushUpdate` (`sync.go`),
  best-effort в горутине, как остальные триггеры.
  - досылается **только «Создана»**: у неё вечный дедуп по адресу, поэтому
    повторные правки проекта безопасны — канал, который об этой заявке уже
    уведомляли, второго сообщения не получит (вставка вернёт `rows=0`, строка в
    логе останется);
  - «Выполнена» здесь намеренно НЕ досылается: перед её вставкой
    `supersedePreviousCompleted` гасит прежние строки того же адреса, и перенос
    заявки между проектами с общим каналом дал бы второй «✅ Выполнена»;
  - закрытую заявку как новую не анонсируем — отказ виден в логе
    (`telegramSkipClosed`), чтобы пропажа снова не была молчаливой.
- Тест `TestTelegramEventOnProjectBind` (появился/сменился/тот же/снят/не было и
  нет/привязка к закрытой) — решение проверяется таблицей, а не логикой в двух
  хендлерах. `gofmt -l` пуст, `go build`/`go vet`/`go test ./...` — 0.
- **Живой E2E после выкладки** (throwaway-заявка, создана SQL без номера, удалена
  после): `sync/push` со сменой проекта 46 → 45 (оба наследуют правило проекта 23)
  дал в логе `telegram notify: request 1725: проект 46 -> 45, досылаем event=created`
  и `... event=created chat -1002668536527 thread 37: rows=1` — событие дошло до
  очереди. Запись в очереди снята до тика воркера (30 с), в клиентский канал
  ничего не ушло; throwaway-строки в `requests`/`telegram_notify_outbox` удалены,
  `leftovers 0`.
- **Известный пробел (осознанно не закрыт):** правило, ЗАВЕДЁННОЕ позже, чем
  создана заявка, по-прежнему ничего не досылает задним числом — триггер стоит на
  изменении заявки, а не правила. **Решение пользователя 22.12.2026: оставлено
  осознанным ограничением, доработку не делать** (ручных досылок 1685 тоже нет).
- Задеплоено 2026-12-01 15:51 MSK скриптом `scripts/lab_deploy.sh` (EXIT=0):
  md5 четырёх файлов совпал на обеих сторонах, health `{"status":"ok"}`,
  `sync/pull` без ключа `401`, `/docs/` 200, в бинаре есть новые строки
  (`project bound after completion`, `досылаем event=`). Коммит `da6762e`
  (ветка `backend`, запушен). Версия плагина не поднималась — TS не менялся,
  самораздача остаётся на 1.1.8.

### 2026-11-19 — заявки с почты снова забираются: только LPITrack + курсор UID

Живая жалоба: результаты перестали приходить с конца сентября, заявки —
через раз. В логе каждый цикл `email ingest: folder …: imap: connection closed`
по Comb/Flam/FlamProp.

- **Причина (воспроизведена на живом ящике).** `processFolder` каждые 2 минуты
  запрашивал ENVELOPE ВСЕХ писем папки ради ключа дедупа. Замерено: 670 конвертов
  ≈ 37 с через go-imap (Python — 11,5 с), Яндекс рвёт IMAP-сессию примерно через
  2 минуты (проверено и простоем, и работой). Сессия одна на четыре папки в
  порядке LPITrack→Comb→Flam→FlamProp: LPITrack обычно успевал, Comb — через раз,
  Flam (1587 писем) — никогда, FlamProp не начинался. К концу сентября папки
  выросли настолько, что обход перестал укладываться в лимит: последний результат
  из Comb — 28.09, из Flam — 25.09.
- **Решение пользователя:** результаты по почте больше не нужны — опрашивать
  только LPITrack. Код разбора результатов оставлен (`fetch-mail` — ручной путь).
- **Правка:** `emailIngestFolders = [LPITrack]`; таблица `email_ingest_cursor` +
  пачка `emailIngestBatchSize=200` UID за цикл; `UidFetch` вместо `Fetch`;
  курсор двигается по непрерывному префиксу писем, записанных в
  `email_ingest_processed` (`advanceCursor`/`settledFromRecorded`); смена
  `UIDVALIDITY` пишется тем же upsert; `retryPendingResults` вызывается до
  IMAP-диалога; `c.Timeout=120s` и `Terminate()` вместо `Logout()`; удалён
  мёртвый `pendingResultMaxAttempts`.
- **Проверки:** `gofmt -l` пуст, `go build`/`go vet`/`go test` — 0; новые чистые
  функции покрыты на 100% (`nextIngestBatch`, `advanceCursor`, `dedupKeyFor`,
  `settledFromRecorded`), CRAP ≤ 7; `dryer --changed` — новых дублей нет.
- **Выложено 2026-11-20 00:12 MSK** (`scripts/lab_deploy.sh`, EXIT=0):
  - бэкап `lab` перед выкладкой — `backups/2026-11-20-pre-cursor/lab-pre-cursor.dump`
    (1 482 541 B, sha256 `42f59168…`), проверен восстановлением в одноразовую БД:
    `restored lab: 744 requests, live: 744`, `restore OK`;
  - текущий образ сохранён тегом `mailers-lab:pre-cursor-20261120` (ID
    `a18a232a3d2f`) — откат без пересборки;
  - источники на сервер: 79 файлов, **md5 совпал** с локальными; сборка
    `golang:1.24-alpine` — `BUILD/VET/TEST=0`, точечный прогон новых тестов — `ok`;
  - в бинаре `email_ingest_cursor`, `advanceCursor`, `settledFromRecorded`,
    `folders=%v`; новый образ `a44d90ea39b0`, `RESTARTS=0`, health
    `{"status":"ok"}`, `sync/pull` без ключа 401, `/docs/` 200, схема отдаётся;
  - после старта: `email ingest: enabled, polling imap.yandex.ru every 2m0s,
    folders=[LPITrack]`; `connection closed` — **0** (за предыдущие 24 ч было
    912); новые строки `email_ingest_processed` — только `LPITrack`;
  - **второй деплой в тот же час** (`2199ba6`, образ `924c5953f034`, старт
    00:18 MSK): `Terminate()` на живой сессии печатал `imap/client: … use of
    closed network connection` каждый цикл — это ровно та строка, по которой
    ищется настоящий обрыв, поэтому закрытие переведено на `Logout` с потолком
    5 с (`Terminate` — только если `Logout` вернул ошибку). После второго деплоя
    таких строк **0**;
  - курсор прошёл бэклог за первые циклы и **сохранился через перезапуск**:
    `0→200→400→600→677` (`UIDNEXT-1`), «новых 0» на каждом шаге — все 670 писем
    уже были в дедупе, счётчики не сдвинулись (`requests` 744, `with external_id`
    587, pending 0), строк по `Comb`/`Flam`/`FlamProp` после выкладки — 0.
    Дальше циклы молчат — это норма (новых писем нет);
  - откат: `docker tag mailers-lab:pre-cursor-20261120 mailers-lab` +
    `docker compose up -d --force-recreate --no-deps lab` (таблицу курсора
    удалять не нужно — старый код её не читает).

### 2026-11-06 (part 2) — дедуп очереди Telegram: архивный статус держал адрес

**Живой повторный разбор заявки 504-ГГ показал, что первая правка не закрыла
случай.** Сообщение всё ещё не уходило; диагностика (лог на каждый молчаливый
выход, добавлен в тот же день) дала точную строку:
`request 1657 event=completed chat -1002668536527 thread 10: rows=0`.
То есть событие дошло до вставки, адрес и правило верны, а `ON CONFLICT DO NOTHING`
вернул ноль строк.

- **Причина — мой же `superseded`.** Индекс был `WHERE status <> 'failed'`, и
  замена переводила первую строку в `superseded` — статус, который правило
  индекса пропускает. Слот оставался занят навсегда: каждое следующее закрытие
  получало `rows=0`, без ошибки и без единого сообщения. «Починил одно место и
  сломал тем же механизмом рядом» — ровно этот класс.
- **Правка.** Индекс переименован и сужен до рабочих статусов:
  `uq_tg_outbox_live … WHERE status IN ('pending','sent')` (в `main.go` — `DROP`
  старого + `CREATE` нового; на живой таблице из 53 строк это секунды).
  Правило «какой статус занимает адрес» записано один раз —
  `liveOutboxStatus(status)` в `telegram_notify.go`, индекс в `main.go` повторяет
  тот же список. Тест `TestLiveOutboxStatus`: `pending`/`sent` держат, `superseded`/
  `failed`/пустой — нет.
- **Диагностика, которая это нашла** (оставлена навсегда): у `triggerTelegramEvent`
  каждый ранний `return` теперь пишет строку с причиной (`telegramSkip*`), плюс на
  каждую попытку вставки — `rows=N attachment=…` и итоговое `nothing enqueued`.
  До этого четыре проверки подряд выходили молча, и пропажу нельзя было объяснить
  вообще ничем.
- **Проверено живьём.** Заявка 504-ГГ: `rows=1`, строка id 61 `sent` в 14:40 MSK,
  сообщение пришло в канал. Индекс на сервере: `uq_tg_outbox_live`, условие
  `status = ANY ('pending','sent')`; `uq_tg_outbox_dest` удалён.
- Деплой: 14:32 MSK, `md5sum` `main.go`/`telegram_notify.go` совпал на обеих
  сторонах, `CREATED 11:32:23Z`, health `ok`.
- **Грабля на будущее:** изменение условия частичного уникального индекса — это
  изменение поведения дедупа, и проверять его надо не «прошло или нет», а
  **таблицей статусов**: какие статусы живые, какие архивные, что каждый делает со
  слотом. Один неучтённый статус — и механизм молча перестаёт работать, ничего не
  пиша в лог.

### 2026-11-06 — повторное закрытие заявки снова уведомляет Telegram

Live complaint: close the request → the channel gets «✅ Выполнена» → send it back
for rework → close again → **no second message**.

- **The trigger was fine; the outbox dedup ate the message.** `triggerTelegramCompleted`
  is called only on a real `→ completed` transition (three paths:
  `setRequestStatus`, `handleKanbanMove`, and the same two used by the plugin/portal),
  so the second closure did reach `triggerTelegramEvent`. What dropped it was
  `uq_tg_outbox_dest (request_id, event, chat_id, thread_id) WHERE status <> 'failed'`
  + `ON CONFLICT DO NOTHING`: the first `completed` row is `sent` forever and blocks
  every later closure of the same request to the same destination. Zero rows
  inserted, no error, no log — the failure was completely silent.
- **Fix in `telegram_notify.go`.** `supersedePreviousCompleted` runs before each
  `completed` insert and moves already **sent** rows of that destination to the new
  status `superseded` (journal keeps them, the channel already got them, the partial
  index ignores them). The dedup now collapses repeats only *within one closure*,
  so a double click or a repeated event still cannot produce duplicates.
  `completedRedeliverEvent(event)` is the pure gate: redelivery for `completed` only —
  «Создана» stays deduplicated forever. A supersede error is logged and skips the
  channel (the previous silent zero-row insert is exactly what hid this bug).
- `enqueued` now comes from `RowsAffected() > 0` — a zero-row insert no longer
  nudges the worker for nothing.
- **Why this was invisible for a month.** Exactly **seven** requests were closed
  more than once (`1657` ×3, `1518`, `1519`, `1385`, `1535`, `1656`, `1522` ×2), all
  before the fix, and each has exactly **one** `completed` outbox row — the second
  rows were never inserted. `1657` was reopened and closed three times on 2026-11-06
  (06:36→09:06, 09:17:46→09:17:52) and still shows one row.
- **Not a defect, checked and left alone.** Rules live on projects `23`
  (`PVC MEMBRANE`) and `24` (`PVC SAMPLES`); `1656`/`1657` belong to 24 and use its
  own rule, so the closure really should have produced a message. The 09:17:52 one
  is explained by timing: the reopen and the close were 6 seconds apart and the
  destination `(chat -1002668536527, thread 10)` already had a `sent` row from
  11:12 — this is exactly the dedup the fix removes.
- Tests: `TestCompletedRedeliverEventOnlyForCompleted`. `go vet`, `go test ./...`,
  `gofmt -l` — clean. No migration needed: no `CHECK` constraint on `status`, the
  partial index is `status <> 'failed'` and `superseded` falls under it.
- **Deployed 2026-11-06 12:26 MSK** (`/opt/mailers`): source `tar` → backup
  `lab-service.bak-lab-20261106` → `md5sum` match on both sides
  (`b8245424d566924a401734744a8922df`) → `docker compose build lab` →
  `up -d --force-recreate --no-deps lab` → `CREATED 09:26:57Z`, health
  `{"status":"ok"}`, `sync/pull` without a key `401`, marker strings in the binary,
  `/internal/telegram/send` reachable from `lab` (`403` on a bad secret).
  **No live closure observed after the deploy yet** — the first real one closes it.

### 2026-10-19 — очередь отправки писем заявки; переиспользование отчёта; фото в DOCX

Живой случай: заявка 494 (`requests.id=1641`) — отчёт 11,9 МБ (6 полноразмерных
фото), каждая отправка собирала его заново, ИИ ждал до 180 с (дважды пришёл
504). Кнопка обрывалась на 30-й секунде, но сервер доводил отправку до конца;
испытатель нажал ещё четыре раза — заказчик получил 5 писем. Дизайн:
`docs/superpowers/specs/2026-10-19-sbe-lims-outbound-email-queue-design.md`,
планы — одноимённые в `plans/`.

- **Очередь.** `sent_emails` стала журналом-очередью: `status`
  (`pending`/`sent`/`failed`, default `sent`), `attempts`, `last_error`,
  `with_attachment`; частичный уникальный индекс
  `(request_id, recipient_type) WHERE status='pending'` — повторный клик не
  плодит строки. `handleSendRequestEmail` только ставит строки и сразу
  отвечает `{ok, queued, already_queued}`. Автоотправка при завершении и
  уведомление о взятии в работу тоже идут через очередь
  (`triggerCompletionEmails`/`triggerProcessingEmail`). `triggerProcessingEmail`
  больше не принимает `assignedTo` — воркер берёт `requests.assigned_to` на
  момент отправки. Удалены `sendCompletionEmails`/`sendAndLog`.
- **Воркер** — новый `outbound_email_worker.go` (тикер 30 с + `outboundWake`,
  поле `Server.outboundWake`): пачка `pending`, группировка по заявке, вложение
  собирается ОДИН раз на заявку, 5 попыток затем `failed`
  (`nextOutboundStatus`). Неудача сборки вложения тоже считается попыткой.
- **Предел SMTP-сессии** — `net.DialTimeout` (30 с) + `conn.SetDeadline` (5 минут)
  вместо `smtp.Dial`: письмо отправляет один воркер, подвисшее соединение не
  должно останавливать всю очередь.
- **Отчёт.** `ensureReport(ctx, id, force)` переиспользует файл из S3, если
  `reportIsFresh`: `generated_at` не старше `MAX(requests.updated_at,
  measurement_results.updated_at, aggregated_results.updated_at)` и
  `ai_state IN ('ok','none')`. `handleGetReport` больше не читает ключ сам;
  `handleRegenerateReport` передаёт `force=true`.
- **`request_reports.ai_state`** (`ok`/`failed`/`none`) + идемпотентный бэкфилл
  (`has_ai` → `ok`, `ai_error<>''` → `failed`, иначе `none`). Отчёт с
  провалившимся ИИ письмом уходит, но готовым не считается — при следующем
  обращении ИИ пробуется снова.
- **Предел ИИ** — 90 с вместо 180 (`reportAITimeout` в `report_ai.go`): потолок
  шлюза провайдера 60 с, ждать дольше нечего.
- **Фото в DOCX** — `prepareDocxImage` (`docx_image_scale.go`), вызов из
  `docxPhotoRegistry.register` (только фото серий): крупнее 250 КБ или сторона
  > 1600 px → 1600 px и JPEG q80 на белом фоне. Графики идут через
  `registerImageBytes` напрямую и НЕ пережимаются — они и так мелкие, а JPEG
  терял бы тонкие линии. Для 494 — ожидаемо ~2–3 МБ вместо 11,9.
- **Проверки:** `go build/vet/test`, `gofmt -l` — чисто; новые юнит-тесты
  (`outbound_email_queue_test.go`, `docx_image_scale_test.go`,
  `report_store_test.go`); `node scripts/check_lab_openapi.mjs` — 90 маршрутов,
  схема сходится; `npx tsc --noEmit`/`npm run build` плагина. **Не задеплоено**
  на момент записи (выкладка — отдельной командой).

### 2026-10-18 — Telegram-уведомления по проектам (правила, очередь, мост)

Дизайн — `docs/superpowers/specs/2026-10-18-sbe-lims-telegram-project-notifications-design.md`,
план — одноимённый в `plans/`. Заявки оповещают в Telegram-каналы о создании и
завершении (по завершении — вложением DOCX-отчёт). Настройка — в плагине ЛИМС
(раздел «Уведомления» → «Telegram»), права admin/superadmin.

- **Схема** (`main.go`, `stmts`): `telegram_notify_rules` (`project_id`,
  `method_id`, `deleted`, `channels` JSONB, `on_created`, `on_completed`,
  `with_attachment`; UNIQUE `(project_id, method_id)`) и `telegram_notify_outbox`
  (очередь+журнал: `request_id`, `event`, `chat_id`, `text`, `with_attachment`,
  `status`, `attempts`, `last_error`, `created_at`, `sent_at`; частичный
  уникальный индекс `(request_id, event, chat_id) WHERE status <> 'failed'` —
  дедуп повторных событий).
- **Новый файл `telegram_notify.go`.** Правило = один метод; наследование по
  дереву `projects.parent_id` с переопределением и исключением: нет своей
  строки → правило ближайшего предка по методу; активная строка → своя;
  `deleted` → тишина и выше не смотрим. Чистый `resolveTelegramRule` (обход
  вверх, юнит-тесты без БД), реальный `s.telegramRuleLookup`.
- **Ручки** (`requirePerm("admin")`, кроме журнала): `GET/PUT
  /api/lab/projects/{id}/telegram-rules` (свои + вычисленные унаследованные с
  проектом-источником), `POST /api/lab/telegram-rules/test` (проверочное
  сообщение), `GET /api/lab/requests/{id}/telegram-log` (`requireLabRead`).
- **Триггеры** `triggerTelegramCreated`/`triggerTelegramCompleted`
  (best-effort, горутина, `context.WithoutCancel`): создание — `handleCreateRequest`,
  `pushCreate` (`sync.go`), `applyApplicationEmail` (`email_ingest.go`);
  завершение — `setRequestStatus` и `handleKanbanMove` рядом с
  `triggerCompletionEmails` (только на реальном переходе). **Правка проекта у
  уже созданной заявки** — `triggerTelegramProjectBind` (2026-12-01, см. запись
  выше): `handleUpdateRequest` и `pushUpdate`. `pushUpdate` (offline-правка)
  завершение по-прежнему не уведомляет — как и письма.
- **Очередь** `startTelegramNotifyJob` (образец `upload_buffer.go`: тикер 30 c +
  «толчок» `Server.notifyWake`), отправка через **portal-embed** (единственный
  держатель SOCKS-туннеля к Telegram) — `POST /internal/telegram/send` и новая
  `/internal/telegram/send-document` (base64 DOCX). Сбой → `attempts++`,
  через 10 попыток `failed`; отчёт не собрался — шлём текстом.
- **Несколько каналов на метод, события — на канал (2026-10-18, дополнение).**
  Хранение остаётся построчным `(project_id, method_id)`; `channels` — список
  `{chat_id,label,thread_id,on_created,on_completed,with_attachment}`. События
  теперь у КАЖДОГО канала (указатели `*bool`: поле не задано у старых записей —
  действует флаг уровня правила). Так один метод шлёт «Создана» в один канал, а
  «Выполнена» (с отчётом) — в другой. `validateTelegramRules`: минимум один
  канал, у каждого непустой `chat_id`, `thread_id>=0`, хотя бы одно событие;
  дублировать адрес `(chat, тема)` в правиле нельзя. Дедуп очереди — по
  конечному адресу: старый индекс `(request_id,event,chat_id)` заменён на
  `(request_id,event,chat_id,thread_id)` (`DROP` + `CREATE` в `main.go`), иначе
  две темы одного чата блокировали бы друг друга. **Задеплоено 2026-10-18**
  вместе с `sbe-lims` 1.1.2: контейнер `lab` пересобран, health ok; в живой БД
  индекс `uq_tg_outbox_dest` есть, старого `uq_tg_outbox_dedup` нет; строка
  `has duplicate channel` присутствует в бинаре.
- **Темы форум-супергрупп (2026-10-18, дополнение).** У канала правила появилось
  `thread_id` (`message_thread_id`; 0/пусто — «General»: без него Telegram всегда
  кладёт сообщение в General). Протаскивается в `sendMessage`/`sendDocument`
  (поле `message_thread_id`), в тест канала (`{chat_id, thread_id}`) и в очередь
  (`telegram_notify_outbox.thread_id`, колонка добавлена идемпотентным `ALTER` —
  таблица уже была развёрнута). Валидация: `thread_id >= 0`. Схема БД правил не
  менялась (`channels` — JSONB). **Задеплоено 2026-10-18** вместе с `lab` 1.1.0:
  колонка `thread_id` подтверждена в живой БД, `portal-embed` пересобран с
  `message_thread_id`; см. `sbe-lims/AGENTS.md` (коммиты и выкладка).
- **Env** (`sbe-core/docker`): у сервиса `lab` — `PORTAL_EMBED_INTERNAL_URL`
  (default `http://portal-embed:3000`) и `TELEGRAM_BRIDGE_SECRET` (тот же, что
  у auth-service/portal-embed).
- **Проверки:** `go build`/`vet`/`test`/`gofmt -l` — чисто; `check_lab_openapi.mjs`
  — 90 маршрутов, схема сходится. Тесты `telegram_notify_test.go`
  (`resolveTelegramRule` — ближайший предок, переопределение, исключение в
  середине, нет проекта, нет строк; `validateTelegramRules`; текст сообщения;
  потолок попыток; решение о вложении).
- **Задеплоено 2026-10-18** (`scripts/lab_deploy.sh`): контейнер `lab`
  пересобран, health `{"status":"ok"}`, `/sync/pull` без ключа 401; новые ручки
  снаружи `telegram-rules`/`telegram-log` — 401, `telegram-rules/test` — 405 на
  GET. Env `PORTAL_EMBED_INTERNAL_URL`/`TELEGRAM_BRIDGE_SECRET` вставлены точечно
  в серверный `docker-compose.yml` (бэкап
  `docker-compose.yml.bak-tg-notify-20261018`) и присутствуют в контейнере.
  Backend- и plugin-коммиты — см. `sbe-lims/AGENTS.md` (выложено, `main` `43bdb23`).

### 2026-10-17 — аналоги по материалу вместо ЕКН; разрез по толщинам

Приложение ИИ-отчёта собирало аналоги точным равенством ЕКН, а ЕКН — артикул
конкретной фасовки: один материал выпускается рулоном 2,10×20 или 2,10×25 м,
плитой 2385×1185 или 2400×1200 мм, в сером/белом/хаки цвете, и каждая комбинация
имеет свой ЕКН. На живой базе ЕКН был заполнен у 69 заявок из 682 — приложение
почти всегда было пустым.

Дизайн — `docs/superpowers/specs/2026-10-17-sbe-lims-analogue-material-identity-design.md`,
план — одноимённый в `plans/`. Решения пользователя (все развилки закрыты в сессии):

- **ключ материала** = (тип, линейка, модификатор);
- **толщина не входит в ключ** — все толщины линейки анализируются вместе, а
  различие толщин показывается в отчёте (закономерности при изменении толщины);
- фасовка (ширина×длина, габарит плиты) и цвет не важны никогда;
- торговые двойники (Ecoplast / ECOROOF / TSTN) и модификаторы (FR / Pro /
  Arctic / **Middle**) — **разные материалы**; `Middle` уходит в ступень 3;
- три ступени: 1 — тот же материал с ЕКН, 2 — тот же материал без ЕКН
  (определён по названию), 3 — модификация линейки; **в статистике не смешиваются**;
- тренд по толщине — текстом только при **3+ испытаниях на каждую толщину**;
  пересечение диапазонов min..max тренд не отменяет, отменяет только смена знака;
- таблица по толщинам — **мини-таблица на каждый показатель** (одна широкая
  отвергнута: нечитаема в DOCX при 6+ показателях);
- мусорный ЕКН (в поле записано название с номером) — вытащить шестизначный
  хвост, лечить.

Файлы:

- `material_key.go` — чистые функции разбора: `ParseMaterialFromName`,
  `ParseMaterialFromFeatures`, `NormalizeMaterialText`, `cleanEkn`,
  `SameMaterial`/`SameMaterialLine`. Без БД и сети.
- `material_cache.go` — таблица `ekn_material_features` (миграция в `main.go`),
  `resolveMaterialKey` (кэш → карточка QRC через ekn-service → разбор названия),
  разбор `data.groups` QRC, ручка `GET /api/lab/materials/{ekn}`.
- `analogues.go` — отбор: `loadAnalogueCandidates` (все заявки метода, LIMIT 2000),
  `classifyAnalogueTier`, три ступени; разрез по толщинам
  (`groupByThickness`), `computeTrend`, `formatThickness`.
- `report_context.go` — `indicatorStat.ByThickness`/`Trend`, `reportContext.Material`,
  `loadAnalogueRequests` переписан на ключ материала.
- `report.go` — приложение: шапка с расшифровкой материала, свод, таблицы по
  ступеням, раздел «Зависимость от толщины» мини-таблицами.
- `report_ai.go` — в контекст ИИ добавлен блок «ЗАВИСИМОСТЬ ОТ ТОЛЩИНЫ» с готовыми
  цифрами и детерминированным выводом; при нехватке данных модели прямо сказано
  не утверждать закономерность.

`ekn_client.go`: новый `lookupEknGroups` (тот же сетевой путь и служебный токен,
что `lookupEknProductName`); недоступность ekn-service не роняет отчёт — материал
определяется по названию.

**Проверки:** `go build`/`go vet`/`go test -count=1 ./`/`gofmt -l` — чисто;
`node scripts/check_lab_openapi.mjs` — 86 маршрутов, схема сходится. Новые тесты:
`material_key_test.go` (15 реальных названий из базы), `material_cache_test.go`
(4 карточки QRC: мембрана, плита, герметик, геомембрана), `analogues_test.go`
(14 случаев ступеней, включая плиты с модификаторами), `thickness_test.go`
(срезы, порог тренда, немонотонность, «ступени 2/3 не в разрезе»).

**Сверка на живых данных (read-only, до деплоя):** метод 1 (ГГ) — 402 заявки из
них 277 без ЕКН, но с маркой в названии; метод 2 — 208/148; метод 3 — 68/42.
Группы по линейке и толщине после разбора — десятки заявок на материал
(Logicroof V-RP: 1,5 мм — 107 заявок, 1,2 — 32, 2,0 — 15; Ecoplast V-RP: 1,2 — 9,
1,5 — 8). До правки у этих же заявок аналогом была только своя фасовка.

**Не делалось:** ручная правка признаков материала (`source='manual'` зарезервирован
в таблице, ручки нет), пересборка уже сохранённых отчётов задним числом, разбор
по фотографии/PDF. Версия плагина `sbe-lims` НЕ поднималась (правка серверная).

### 2026-10-16 (hotfix) — таблицы DOCX: обязательный `<w:tblGrid>`; уникальные id рисунков

Живая жалоба по скачанному отчёту: Word ругается при открытии, «таблицы все
сломанные». Разбор файла: `<w:tbl>` — 7, `<w:tblGrid>` — 0. По ECMA-376
(`CT_Tbl`) `w:tblGrid` ОБЯЗАТЕЛЕН; без него Word считает пакет повреждённым.

- `protocol.go`: `renderTableDocx` и `renderStaticTableDocx` теперь пишут
  `<w:tblGrid>` с `<w:gridCol/>` по числу столбцов сразу после `</w:tblPr>`.
  Правка — общая для **обычного протокола** тоже (там таблицы были с тем же
  дефектом, просто DOCX с таблицами в реальном Word до этого не открывали).
- `protocol.go`: `docxDrawingXML` получил `picID` — `wp:docPr`/`pic:cNvPr`
  раньше были жёстко `id="0"` у ВСЕХ изображений (дубликаты id — тоже повод для
  Word «восстановить документ»); теперь id уникален (`registerImageBytes`
  передаёт порядковый номер).
- `protocol.go`: `registerImageBytes` даёт медиа отдельный префикс `reportimgN.*`
  вместо `imageN.*` — у бланка в `word/media` свои `image1.png`/`image2.png`
  (логотип/водяной знак, ссылки из header/footer); имя `imageN.*` при двух
  PNG-графиках пересеклось бы с ними и затёрло оформление бланка (найдено при
  разборе скачанного отчёта: у нас были `.jpg` + один `.png`, потому не
  проявилось).
- **Главная причина «Файл повреждён» с картинками (2026-10-16, вторая итерация
  hotfix).** id рисунков идут начиная с 1 и совпадали с id РИСУНКОВ БЛАНКА в
  шапке/футере (там заняты id 1..6, 10, 13, 15, 16, 25). Word требует
  уникальности `wp:docPr` **по всему документу, включая колонтитулы**; при
  совпадении пакет объявляется повреждённым. Симптом ровно как у пользователя:
  без картинок — цело, один рисунок — часто проходило, **несколько — стабильно
  ошибка**. Исправлено: `docxDrawingIDBase = 1000` — наши id (`1000+N`) заведомо
  выше бланковых. Проверено локально в MS Word: документ с бланком и ТРЕМЯ
  рисунками до фикса — «Файл повреждён», после — открывается; тот же документ без
  бланка (3 рисунка) открывался и до фикса — это и указало на колонтитулы бланка.
- Регресс-тест `TestStaticTableDocxHasTblGrid`. `gofmt`/`go build`/`go test` —
  чисто. Версия плагина не поднимается (правка чисто бэковая). Задеплоено.

### 2026-10-16 — ИИ-отчёт по испытанию на бланке + приложение статистики

Прямой запрос пользователя (дизайн — `docs/superpowers/specs/2026-10-16-sbe-lims-ai-report-design.md`,
план — одноимённый в `plans/`). Отчёт = протокол (блоки метода, таблицы,
графики, фото) + ИИ-разделы по `methods.report_instruction` + приложение со
статистикой по аналогичным объектам (тот же ЕКН + тот же метод); всё на
корпоративном бланке. Собирается автоматически при завершении заявки,
вкладывается в письмо заказчику, доступен скачиванием и пересборкой.

- **Поле метода** `report_instruction TEXT` (миграция `main.go`; `Method`
  `references.go`, `MethodConfig`/`loadMethodConfig` `results.go`, `PATCH
  /methods/{id}` `lims_refs.go` COALESCE, pull `sync.go`, `openapi.yaml`).
- **Бланк** — `template/standard.docx` (копия из `sbe-agent/agent-service`,
  SHA-256 совпадает) + `template.go` (`//go:embed`). `Dockerfile` — строка
  `COPY template ./template` (иначе `go:embed` рвёт сборку — те же грабли, что
  со `static`).
- **Рендер на бланке** — `report_docx.go`: `splitTemplateBody` (перенос из
  `agent-service/files.go`) + `reportDocx` (тело из `buildDocxBodyInner`,
  поверх — части бланка; слияние `word/_rels/document.xml.rels` и
  `[Content_Types].xml` бланка с media содержимого; rel-id содержимого —
  `rIdPhotoN`, не пересекается с `rIdN` бланка).
- **Тело** — `protocol.go`: вынес `buildDocxBodyInner` (общий для обычного
  протокола и отчёта). Заодно **график в DOCX теперь встраивается картинкой**
  (`renderBlockChartDocx` → `renderChartConfigPNG` → `docxPhotoRegistry.
  registerImageBytes`), а не текстовой пометкой — требование «с графиками».
- **Статистика и контекст** — `report_context.go` (`loadReportContext`, батч по
  аналогам; чистые `computeIndicatorStats`/`buildAnalogues`/`orderedMethodAttributes`).
- **Композиция** — `report.go` (`composeReportBlocks`/`composeAppendixNodes`,
  типы `aiSection`/`aiSections`).
- **ИИ** — `report_ai.go`: `generateReportSections` → новая внутренняя ручка
  `llm-service` `POST /internal/llm/complete` (`X-Service-Secret`,
  `LLM_SERVICE_URL`) на ОБЩЕМ ключе; пустая инструкция/сбой → фолбэк без
  ИИ-разделов (`has_ai=false`).
- **Хранение/ручки** — `report_store.go`: таблица `request_reports`, S3
  (`lab/{id}/report-{unix}.docx`), `ensureReport`, `GET .../report.docx`
  (`requireLabRead`), `POST .../report` (`requireLabAccess`).
- **Письмо** — `outbound_email.go` `completionAttachment` → отчёт (при полном
  сбое — обычный протокол, как раньше).
- **Инфраструктура** — `sbe-core/docker/docker-compose.yml`: у сервиса `lab`
  `LLM_SERVICE_URL`/`LLM_SERVICE_SECRET`.
- Тесты: `report_docx_test.go`, `report_context_test.go`, `report_compose_test.go`,
  `report_ai_test.go`. `gofmt`/`go build`/`go vet`/`go test` — чисто;
  `check_lab_openapi.mjs` — 85 маршрутов. Версия плагина `sbe-lims` 1.0.16 →
  **1.0.17**.

### 2026-10-01 — развёрнуто на VDS (партии 1, 2, 4)

Контейнер `lab` пересобран и поднят скриптом `scripts/lab_deploy.sh` (откат —
`lab-service.bak` рядом): health `{"status":"ok"}`, закрытая ручка `sync/pull`
без ключа даёт 401, `/api/lab/docs/` — 200, схема отдаётся. В бинаре проверены
новые строки `object_id and object cannot be used together`,
`method_id does not match request method`,
`forbidden: cannot attach files to this request`; новый маршрут
`GET /api/lab/buffer/status` без ключа отвечает 401.

Аутентифицированный E2E проведён 2026-10-01 по реальному JWT (magic-link
портала, `channel=web`, владелец/супер-админ). Проверено, без записи в боевые
данные:
- права на агрегаты: скрытая заявка — `viewer` 403, `admin` 200; обычные
  результаты ведут себя так же (то же и раньше);
- чужой `method_id` у серии — 400 `method_id does not match request method`;
- upload без `request_id` — 400; с несуществующей заявкой — 404 (до S3);
- `sync/push` со старой `updated_at` — `outcomes: [{status:"rejected"}]`;
- подмена роли (`X-View-As-Role`) применяется (`role: viewer`).
Не проверялись вживую (берегли боевые данные): успешная загрузка файла с
`file_key`, создание заявки с `object` и цели существующего объекта, очистка
статистики при удалении последней серии — покрыты unit-тестами и кодом.

### 2026-10-01 - партия 4 аудита: атомарный объект и заявка (локально, не развёрнуто)

В `POST /requests` и `PATCH /requests/{id}` добавлен необязательный блок
`object`. Если он задан, сервер создаёт объект и заявку в одной PostgreSQL
транзакции: ошибка создания/изменения заявки откатывает объект и не оставляет
сироту. Старый `object_id` остаётся совместимым путём; передать оба варианта
одновременно нельзя (400).

Карта `target_indicators` теперь принимается вместе с созданием/правкой заявки
и мержится в `objects.characteristics` точечно по method id, без полной замены
характеристик общего объекта. Сервер валидирует, что каждый method id относится
к заявке и значение входит в шкалу метода. Это устраняет ситуацию, когда портал
требовал выбор цели, но тихо не сохранял её у существующего объекта.

Портал подготовлен в отдельном worktree: новый объект передаётся транзакционно,
а быстрые EKN-ответы и переключение «просматривать как» защищены generation
guard. Рабочий каталог `sbe-web` с чужой правкой `agent/tools.ts` не менялся.
Проверки: `go vet ./...`, `go test -count=1 ./...`, `node
scripts/check_lab_openapi.mjs`, `vue-tsc --noEmit` и Vite build worktree -
зелёные. Vite сообщил только стандартное предупреждение о крупных чанках
KbView/AgentView. VDS, Docker-контейнеры и самораздача не затрагивались.

### 2026-10-01 - партия 2 аудита: адресный результат sync/push (локально, не развёрнуто)

`POST /sync/push` раньше возвращал только суммарные `inserted`/`updated` и
созданные заявки. Клиент не мог понять, какая именно правка не прошла LWW,
была отклонена по правам или упала на ошибке, и помечал все локальные записи
синхронизированными. Новый массив `outcomes` возвращает по каждой записи
`client_id`, `request_id`, `status` (`created`/`updated`/`rejected`/`failed`),
созданную заявку при `created` и безопасный текст причины при отказе.

Старые поля ответа оставлены для обратной совместимости. Клиентская половина
держится локально до согласованной раскатки сервера: новый клиент без
`outcomes` намеренно оставляет заявку `local`, а не рискует молча потерять
правку, поэтому выпускать его раньше сервера нельзя.

Проверки этой серверной половины: `go vet ./...`, `go test -count=1 ./...`,
`gofmt -l .` и `node scripts/check_lab_openapi.mjs` - зелёные. Контейнер на
VDS не трогался.

### 2026-10-01 - партия 1 аудита: границы доступа и целостность данных (локально, не развёрнуто)

Первая партия плана `docs/superpowers/plans/2026-10-01-lims-audit-remediation-plan.md`.
Все изменения этой записи проверены только локально; контейнер на VDS не
пересобирался и не перезапускался.

- `GET /requests/{id}/results/aggregated` теперь проходит `requireLabRead`, как
  обычные результаты и протокол. До этого app-level viewer мог перебором id
  прочитать агрегированные данные невидимой заявки.
- `POST /requests/{id}/results` после разбора тела сверяет `method_id` с
  каноническим `requests.method_id`. Нельзя создать серию под произвольным
  методом, который не принадлежит заявке. Удаление и пересчёт серии также ищут
  её только в каноническом методе заявки.
- При удалении последней реальной серии, отсутствии статистики или агрегированных
  формул прежние строки `auto_statistics` и `formula_aggregated` удаляются. Раньше
  они продолжали отображаться как актуальные, хотя измерений уже не было.
- HTTP `POST /file` требует положительный `request_id`, проверяет существование
  заявки и право владельца либо `requireLabAccess` ДО обращения к S3. Ответ
  теперь содержит `file_key`, который уже ожидает `sbe-requests`. Если регистрация
  нового файла в БД не удалась после S3-upload, `S3Store.Delete` удаляет объект
  и буферную очередь best-effort, чтобы не оставлять сироту. Общий helper
  сохранил совместимость с email-ingestion и его pending-путём (`requestID=0`).
- Swagger обновлён: обязательный `request_id`, 400/403/404 и
  `UploadFileResponse` с `file_key`.

Проверки: `go vet ./...`, `go test -count=1 ./...`, `gofmt -l .`,
`node scripts/check_lab_openapi.mjs` - зелёные. Добавлен unit-тест инварианта
метода заявки. Локальная Docker-сборка `mailers-lab:audit-local` прошла; образ
не запускался. Полный E2E с PostgreSQL/JWT/S3 отложен до согласованного окна
обслуживания: локальный compose без `.env` не поднимает тестовую БД.

- **2026-09-21 — номер заказчику пересчитывается при смене проекта.** Жалоба
  пользователя: проект у заявки меняешь, а код проекта в номере остаётся
  прежним. Причина одна на оба клиента — номер собирается только при создании
  (`buildNumbers`), а оба пути правки (`handleUpdateRequest` для веба,
  `pushUpdate` для плагина) меняли `project_id` и номер не трогали: пересчитывать
  его было попросту некому. Заведена `rebuildCustomerNumber`, зовётся из обоих
  путей, когда проект действительно изменился; `pushUpdate` ради этого обёрнут
  в транзакцию. `lab_number` не трогаем — кода проекта в нём нет.
  - **Коды метода и лабы читаются напрямую по id, без `loadMethodLabRow`.** Пара
    зафиксирована при создании заявки, и если связь в `method_labs` потом убрали
    из справочника, номер обязан пересобраться, а не потеряться на проверке.
  - **Отметки времени заявок и справочников pull переведены на `RFC3339Nano`**
    (15 мест в `requests.go`, `sync.go`, `projects.go`). Без этого пересчёт не
    доехал бы до людей вовсе: клиент хранит `updated_at` с миллисекундами, а
    усечённая до секунд серверная отметка проигрывает LWW-слияние собственной
    же записи клиента. Та же ошибка уже ловилась на `mailer-service` и
    `documents-service` 2026-09-19 — здесь она была третьей по счёту. Остальные
    места сервиса (`Format(time.RFC3339)` ещё примерно в двух десятках) не
    трогали: править по мере правки каждого пути.
  - **Попутно найдена и исправлена вторая ошибка.** В `handleUpdateRequest`
    вычислялся `effProjectID` (включая создание ЕКН-проекта через
    `ensureEknProject`), а в `UPDATE` подставлялся `req.ProjectID`. То есть при
    пустом проекте и заданном ЕКН проект заводился в базе и тут же терялся —
    заявка оставалась без него. Никем не заявлена, найдена при разборе.
  - **`loadVisibleProjects` больше не путает «не видно» и «не смогли
    проверить».** Ошибка запроса членства в группе возвращала `false`, то есть
    сбой базы отдавал клиенту пустой список проектов как правду; плагин затирал
    им свой кэш, и в форме заявки было нечего выбрать до следующего удачного
    pull. Теперь ошибка идёт наружу и pull честно отказывает — прежний кэш у
    клиента остаётся на месте.
  - **`mapEmailPriority` принимает шесть слов вместо трёх.** К словам
    легаси-трекера («Обычный», «Критичный», «Блокер») добавлены «Средний»,
    «Критический», «Блокирующий» — подписи важности в интерфейсах
    стандартизируются, а шаблоны писем трекера мы не меняем, поэтому старые
    слова остаются навсегда.
  - Новый `requests_test.go`: формат `buildNumbers` (страховка от расхождения с
    двумя копиями формулы на TypeScript — `sbe-core/src/utils/request-number.ts`
    и копия в портале, их между собой сверяет
    `scripts/check_request_number.mjs`), инвариант «смена проекта меняет только
    номер заказчику» и таблица слов `mapEmailPriority`.
  - Дизайн — `docs/superpowers/specs/2026-09-21-requests-edit-and-priority-filter-design.md`,
    план — одноимённый в `plans/`. **Задеплоено 2026-09-21** скриптом
    `scripts/lab_deploy.sh` (новый, по образцу `mailer_deploy.sh`): контейнер
    `lab` пересобран, health OK, закрытая ручка отвечает 401, в бинаре есть и
    `rebuildCustomerNumber`, и шаблон `RFC3339Nano`. Откат — `lab-service.bak`
    рядом. Живой прогон со сменой проекта на боевых данных ещё не делался.

- **2026-09-21 — ⚠️ реальная потеря данных: сохранение формы стёрло данные
  прибора.** Заявка 1578 (`PVC SAMPLES-468/2026-ЛПИ-ГГ`), серия 1. В 14:02:06
  UTC сохранение формы испытателя заменило `values` целиком и унесло двенадцать
  приборных полей: `tp1_smog`…`tp4_smog`, `temp_of_smog`, `time_of_max_temp`,
  `smoke_temp_curve`, `num_channels`, `pre/main/post_time_seconds`,
  `poll_interval_seconds`.
  - **Почему именно тогда.** Это был первый боевой прогон приборного буфера
    (`instrument_result_buffer`, QR-хэш). Сервер подмешивает значения буфера в
    серию В МОМЕНТ сохранения (`claimInstrumentBuffer` в `handleCreateResult`),
    а модель формы у клиента их не получает. Следующее сохранение из той же
    формы пришло без них — и `saveResultSeries`, который писал `values`
    целиком, их стёр.
  - **Почтовый путь этим не страдал**, и цифры это подтверждают: сохранений
    поверх уже имевшихся приборных полей — 183, поля уцелели в 182. С почтой
    данные уже лежат в серии, когда приложение её открывает: форма загружает
    их и отправляет обратно.
  - **Версия «повторно отправили тот же хэш» проверена и отпадает.** При
    повторном хэше `claimInstrumentBuffer` не находит строку с
    `consumed_at IS NULL`, и обработчик отвечает 400 ДО сохранения. Тогда не
    было бы ни записи в журнале, ни затирки. Запись есть — значит второе
    сохранение пришло без хэша.
  - **Правка:** `carryOverUnownedValues` — поля, которых нет во входящем наборе
    и которыми не распоряжается форма испытателя метода
    (`operatorFormAttributeIDs`), переносятся из сохранённой серии. Перенос
    идёт ДО `applyFormulas`, чтобы производные считались по полному набору.
    Сплошное слияние не годится: поле, которое форма показывает, испытатель
    вправе очистить. Состав формы не прочитался — переносим всё недостающее:
    лишнее поле чинится повторным вводом, потерянные данные прибора — нет.
    Тесты — `results_carryover_test.go`. **Задеплоено и запушено 2026-09-21**
    (`scripts/lab_deploy.sh`, ветка `backend`), наличие правки в бинаре
    проверено; восстановленные данные заявки 1578 перезапуск пережили.
  - **Восстановлено** из снимка «до» в журнале изменений
    (`scripts/restore_1578_instrument_values.sql`); значения сверены с записью
    буфера, кривая дыма совпала побайтово, ручной ввод испытателя не тронут.
  - **Сегодняшняя раскатка ни при чём**: коммиты партии про номера трогали
    `requests.go`, `sync.go`, `projects.go`, `email_ingest.go`, `main.go`,
    `Dockerfile`, `static.go` — `results.go` и путь сохранения не тронуты.
    Совпадение по времени (контейнер поднялся в 13:54:42) проверено и
    объясняется тем, что испытатель в этот день впервые пользовался буфером.
  - **Ложная тревога при разборе, записана в назидание.** Мне показалось, что
    классификация сломана: её субъекты ссылаются на `avg_temp_of_smog` и
    `agg_comb_length`, а в статистической строке лежат `temp_of_smog_avg` и
    `average_comb_length_avg`, и ни одного выходного атрибута группы в строке
    нет. На деле расчёт исправен: агрегированные входы и выходы классификации
    **нигде не хранятся** — их считают на лету при чтении (см. комментарии про
    aggregated-only входы вроде `agg_flam_flow_density`, который «никогда не
    появляется» в per-series values). Проверка «ключа нет в базе» к ним
    неприменима: в базе их нет ни у одной из заявок, и это норма.

- **2026-09-21 — страница со списком ручек (Swagger).** Правило корневого
  AGENTS.md требует её «по мере очередного планового обновления сервиса»; у
  `lab-service` её не было, а правка номеров как раз такое обновление.
  Подробности — раздел «Страница со списком ручек» выше. Схема покрывает все 82
  операции; сверка с `main.go` — `scripts/check_lab_openapi.mjs`, проходит.
  Версия плагина не поднималась: правка чисто серверная. **Не задеплоено** —
  контейнер с этой правкой не пересобирался.

- **2026-09-12 — исполнитель назначается по факту ввода результатов.** Живая
  жалоба: заявка при первом сохранении серии сама переходила в «В работе» (так и
  задумано, 2026-09-05), но исполнитель оставался пустым, и назначать его
  приходилось вручную. Автопереход ставил ТОЛЬКО статус: `setRequestStatus`
  трогает `assigned_to` единственным способом — очищает при возврате в `new`.
  - Ломалось два места, а не одно. Карточка падала в ячейку «Не назначено»
    колонки «В работе», откуда испытатель забрать её не может (канбан разрешает
    двигать только свою карточку — `canApplyKanbanMove`), то есть требовался
    руководитель. И тем же переходом уходило письмо в LPITrack с текстом «взята
    в работу испытателем **не назначен**» (`triggerProcessingEmail` берёт
    исполнителя из `assigned_to`), а из-за дедупа по `sent_emails`
    (`lpitrack_processing`) исправленное письмо после ручного назначения уже НЕ
    отправляется — у заявок, прошедших этот путь до фикса, у получателя так и
    осталось «не назначен».
  - Фикс: `shouldAutoAssignToOperator` (чистая функция, как соседняя
    `shouldAutoTransitionToProcessing`) + `assignRequestTo` в `requests.go`,
    вызов — в `handleCreateResult` сразу после успешного сохранения серии.
    Исполнителем становится тот, кто ввёл результаты, если (а) исполнителя ещё
    нет — переназначение остаётся ручным делом руководителя, (б) вводящий
    действительно `lab_operator`/`lab_admin` этой лаборатории (та же проверка
    цели, что в `kanban-move`). Срабатывает и когда статус уже `processing`, но
    ячейка пустая (руководитель перевёл карточку, не назначив).
  - Порядок важен: назначение идёт ДО `setRequestStatus`, и `existing.AssignedTo`
    обновляется в памяти — иначе письмо в LPITrack снова ушло бы с «не назначен».
  - В самом UPDATE стоит условие «исполнитель пуст» — защита от гонки: чужое
    назначение, случившееся между проверкой и запросом, не затирается.
  - `go build`/`go vet`/`go test -count=1 ./...` — чисто, добавлен
    `TestShouldAutoAssignToOperator` (свой испытатель, админ лабы, аудитор,
    посторонний, уже назначенная другому и ему же). Версия плагина НЕ поднимается
    — правка чисто серверная.

- **2026-09-11 — группы полей формы испытателя: две строки структур и тест на
  сохранность схемы.** `MethodOperatorForm.Groups` (`json.RawMessage`) и
  `OperatorFormField.GroupID` — сервер группы НЕ интерпретирует, поля описаны
  ровно затем, чтобы `PATCH /methods/{id}` их не вырезал. Та же дисциплина, что
  у `Timer`/`Default`/`Visibility`, и та же причина: ключ, не описанный в
  Go-структуре, молча исчезает при пересохранении метода — дефект уже дважды
  доходил до прода.
  - Новый `TestParseMethodOperatorFormKeepsClientSchema` (`results_test.go`)
    проверяет round-trip всего набора клиентских ключей сразу (`groups`,
    `group_id`, `timer`, `visibility`, `default`, `suggestions`). До него
    round-trip формы не проверялся вовсе — при том, что ломался дважды.
  - Сворачивание блока во 2-й и последующих сериях и подстановку значений
    предыдущей серии делает мобильный клиент при вводе (дизайн:
    `docs/superpowers/specs/2026-09-11-sbe-lims-operator-form-groups-design.md`),
    поэтому в БД у каждой серии остаётся полный набор значений, а протокол,
    динамические таблицы, формулы и классификация не менялись.
  - `go build`/`go vet`/`go test -count=1 ./...` — чисто. Версия плагина
    `sbe-lims` поднята (1.0.7) — менялся и сам плагин, не только сервис.
  - **Задеплоено в тот же день**: контейнер пересобран, health `{"status":"ok"}`,
    в бинаре присутствуют обе новые метки схемы (`groups,omitempty`,
    `group_id,omitempty`) — это и есть подтверждение, что запущен новый код, а не
    надпись в логе сборки.

- **2026-09-09 — права переехали в auth-service.** Глобальная роль в приложении и
  общий доступ больше не читаются из локальных `lab_permissions`/
  `lab_common_access` — источник правды один на всю систему (дизайн:
  `docs/superpowers/specs/2026-09-09-central-permissions-design.md`, подробности —
  `sbe-core/auth-service/AGENTS.md`, запись 2026-09-09). Причина: семь копий
  одного кода прав разошлись, и в Фотобанке настройка «Нет общего доступа»
  молча перестала работать.
  - Новый `authperms.go` — **файл идентичен во всех plugin-сервисах** (их список — в корневом AGENTS.md,
    число здесь намеренно не дублируется), правки
    только сразу во всех (тест — в `photo-service/authperms_test.go`). Держит
    карту «email → роль» приложения, полученную из auth-service, со свежестью
    30 секунд; если auth недоступен, работает по последней известной карте и
    пишет предупреждение — падение auth не должно гасить все плагины разом.
  - Запись прав ушла прокси в auth-service (`setPermissionUpstream`/
    `setCommonAccessUpstream`); право проверяет он же. Внешние
    `/api/lab/permissions*` остались прежними — плагин и веб-портал не
    менялись.
  - Дефолт, когда общий доступ приложения не настроен вовсе: доступа нет.
  - Локальные таблицы прав оставлены нетронутыми как путь отката; данные
    перенесены в центральную таблицу с проверкой количеств.


- **2026-09-08 — `group_by` над `/api/lab/requests/search` (day/week/month/project/inventor/method), сочетается с `query`.**
  Живой инцидент: агент на запрос «статистику по заказчикам» вытащил все
  сырые заявки для ручной сверки со списком проектов → таймаут 504 у
  провайдера LLM (тот же класс проблемы, что уже чинили для дат/YouGile).
  Дизайн — раздел 3 в `docs/superpowers/specs/2026-09-07-lims-attribute-
  search-design.md` (расширение того же документа/эндпоинта, оформлено
  отдельным разделом задним числом при закрытии разрыва документации).
  - `group_by=day/week/month` — `groupByPeriod`, распределение совпавших
    заявок по дате регистрации/завершения. `group_by=project/inventor/
    method` — `groupByDimension`, распределение по заказчику/испытателю/
    методу с именами из справочников, отсортировано по убыванию.
  - `query`+`group_by` сочетаются одним вызовом — группировка считается
    НАД ВСЕМИ совпавшими заявками, не только показанной страницей.
  - `search_test.go` дополнен тестами на `groupByPeriod`/`groupByDimension`.
  - `go build`/`go vet`/`go test ./...` — чисто. Версия плагина не
    поднимается — изменения только в `lab-service/` (ветка `backend`).

- **2026-09-07 — новый эндпоинт `GET /api/lab/requests/search`: свободный поиск заявок
  по ЛЮБОМУ атрибуту, не только по колонкам `requests`.**
  Дизайн: `docs/superpowers/specs/2026-09-07-lims-attribute-search-design.md`
  (прошёл полный цикл brainstorming-скила: вопросы → варианты архитектуры → секции
  дизайна → одобрение пользователем). Жалоба пользователя: «в ЛИМС у нас десятки
  атрибутов, но поиск только по нескольким доступен». Разбор показал: `GET
  /api/lab/requests` не принимал вообще никаких параметров поиска, а материал/
  изготовитель/характеристики/наблюдения физически недостижимы клиенту — лежат в
  трёх разных JSONB-блобах (`objects.characteristics`, `measurement_results.values`,
  `aggregated_results.result_data`) с разным набором ключей на каждый метод
  испытания, без общего словаря атрибутов между методами.
  - **Только агент** (LogicTEAM.007, тул `get_lims_requests` с новым параметром
    `query`) — не UI плагинов ЛИМС/«Заявки на испытания» (по решению пользователя,
    осознанно вне объёма этой итерации).
  - **Архитектура** (`search.go`, новый файл): сервер на каждый запрос поиска сам
    "расплющивает" нужные таблицы в память — `loadVisibleRequests` (та же видимость,
    что у обычного списка, новой дыры в правах нет) + батч-запросы по одному на
    таблицу (`projects`/`inventors`/`objects`/`measurement_results`/
    `aggregated_results`, НЕ N+1 на заявку). На каждую заявку строится список полей
    (Название/Описание/Заказчик/Испытатель/Номера/Объект/Характеристики объекта/
    Результаты измерений/Итоговые результаты); JSONB-блобы разворачиваются в
    `ключ: значение`. Осознанно НЕ материализованный Postgres FTS-индекс (как в
    `photo-service`, `to_tsvector('russian')`) — при текущем объёме данных (сотни/
    низкие тысячи заявок) это была бы избыточная работа; формат ответа спроектирован
    так, чтобы позже заменить внутреннюю реализацию на FTS без слома контракта.
  - **Поиск**: запрос разбивается на значимые слова (короче 2 символов и частые
    предлоги отбрасываются), сравнение — регистронезависимое + транслитерация
    кириллица↔латиница в обе стороны (тот же приём, что уже чинил баг ПИР/PIR для
    писем/документов). Заявка совпадает, если КАЖДОЕ слово запроса нашлось хотя бы
    в одном поле (слова могут быть в разных полях — не точная фраза).
  - **`matched_in`** в ответе — для каждой заявки список `{field, snippet}`: где
    именно нашлось совпадение. Прямое требование пользователя во время брейнсторма —
    агент должен честно объяснять находку, а не выдумывать контекст.
  - Дополнительные фильтры `lab`/`status`/`compliance`/`date_from`/`date_to` — те же,
    что уже были у обычного списка заявок, применяются на сервере ДО поиска (можно
    сочетать: «прочность алюминия в лаборатории пожарных испытаний за март»).
  - Роут `GET /api/lab/requests/search` зарегистрирован ДО `GET /api/lab/requests/
    {id}` — конфликта нет, Go 1.22+ ServeMux сам отдаёт приоритет буквальному
    сегменту перед `{wildcard}`.
  - Юнит-тесты (`search_test.go`) на чистые функции `buildSearchFields`/
    `matchSearchWords`/`searchWords` — без БД: совпадение слов в разных полях,
    обязательность ВСЕХ слов запроса (не OR), транслитерация, поиск в
    `measurement_results.values`, отсечение предлогов, пустой запрос.
  - **Не делаем в этой итерации (сознательно)**: точные фасетные фильтры по
    конкретному id атрибута метода (диапазоны вроде «прочность ≥ 50») — атрибуты не
    стандартизированы между методами, это отдельная более крупная задача.
  - `go build`/`go vet`/`go test ./...` — чисто. Задеплоено на прод (`docker compose
    build lab` + `up -d lab`), health OK, роут отвечает 401 без авторизации
    (зарегистрирован).
  - Версия плагина `sbe-lims` НЕ поднимается — изменения только в
    `lab-service/` (ветка `backend`), сам плагин (TS/JS) не менялся.

- **2026-09-04 — фикс `handleSetTargetIndicator`: `jsonb_set` не создавал промежуточный ключ `target_indicators`.**
  Живой инцидент при массовой простановке целевых показателей по запросу
  пользователя (заявки проектов PVC MEMBRANE/PVC SAMPLES без заданного
  показателя — 292 ГГ/161 ГВ/42 РП). Первая же тестовая запись (`POST
  /requests/{id}/target-indicator`) вернула `{"ok":true}`, но значение не
  сохранилось. Причина — Postgres `jsonb_set(characteristics, ARRAY
  ['target_indicators', method_id], value, true)`: `create_missing=true`
  достраивает только ПОСЛЕДНИЙ уровень пути, а не промежуточные контейнеры —
  если `characteristics` вообще не содержал ключа `target_indicators`
  (486 из 502 объектов этих двух проектов), вызов молча возвращал документ
  без изменений. Обнаружено сразу, до запуска на всём массиве — успели
  проверить на одной заявке (939) до полного прогона.
  - **Фикс**: `jsonb_set` теперь одним уровнем прямо по `characteristics`
    (путь `{target_indicators}`, гарантированно существующий верхний
    объект), значение — уже домёрженный в SQL объект `coalesce(
    characteristics->'target_indicators', '{}'::jsonb) || jsonb_build_object
    (method_id, indicator)`. Дочитал по PostgreSQL-докам и перепроверил
    `SELECT`-дозапуском на реальном объекте (939) до деплоя.
  - Задеплоено на VDS, полный прогон повторён (идемпотентно — уже верно
    записанные 180 заявок из первого захода вернули 409, остальные 315
    записались и пересчитались). Итог сверен сквозным запросом: 0 пустых
    из 502 заявок, значения точно совпадают с запрошенными (кроме одной
    заявки, у которой целевой показатель уже был задан вручную раньше —
    корректно не тронута гвардом «только если не задан»).
  - `go build ./...`/`go vet ./...`/`go test ./...` — чисто.

- **2026-09-04 — `POST /requests/export-summary.xlsx` — сводный Excel-экспорт по нескольким заявкам.**
  Прямой запрос пользователя: при выделении нескольких заявок в веб-версии
  (механизм выделения уже был — под пакетную печать QR, `sbe-web/AGENTS.md`)
  скачать сводную таблицу с агрегированными результатами; если выбраны
  заявки нескольких методов — каждый метод на отдельном листе.
  - Новый файл `export_summary.go`, новый роут в `main.go` (сразу после
    одиночного `GET /requests/{id}/export.xlsx`), гейт `requirePerm("viewer")`
    + инлайновая проверка видимости `requireLabRead` на каждый id из тела
    запроса — недоступные заявки молча исключаются из выборки (тот же
    принцип, что и у общего списка видимых заявок — не палим вызывающему
    сам факт существования чужого id), 400 только если ВСЕ id оказались
    недоступны.
  - Загрузчики `loadMethodConfig`/`loadAggregatedRow`/`loadStatsRow` — те же
    самые, что уже использует одиночный `handleExportExcel` (`export.go`),
    просто в цикле по группе заявок одного метода вместо одной заявки.
    Идентификационные колонки (номер/внешний ID/объект/заказчик/дата)
    батчатся одним `id = ANY($1)` запросом на весь список (тот же паттерн,
    что `enrichResultCompliance` уже использует) — без N+1 по ним; сами
    agg/stats всё ещё грузятся по 2 запроса на заявку (N+1) — как и у
    одиночного экспорта, отдельного батч-загрузчика для них в кодовой базе
    не было, оставлено на будущее, если станет узким местом на больших
    выборках.
  - Имя листа = код метода (санитизация под лимиты Excel — без `: \ / ? * [ ]`,
    ≤31 символ, дедуп при коллизии через суффикс « (2)», « (3)» ...).
    Колонки результатов — объединение (union) ключей agg+stats по ВСЕМ
    заявкам группы, сортировка по алфавиту, подпись — то же имя атрибута
    метода, что уже резолвит одиночный экспорт (fallback на сырой ключ).
  - Плагин `sbe-lims` этой правкой не затронут (изменения только в
    `lab-service`) — версия не поднималась по правилу «бэк без изменений
    плагина не бампает версию».
  - `go build ./...`/`go vet ./...`/`go test ./...` — чисто.

- **2026-09-04 — `POST /requests/{id}/target-indicator` (владелец заявки); 4-й вид «Справка».**
  Две задачи пользователя.
  1. **`POST /api/lab/requests/{id}/target-indicator`** (`requests.go`,
     `handleSetTargetIndicator`) — узкий эндпоинт, отдельный от общего
     `PATCH /objects/{id}` (тот — editor+, полная замена `characteristics`,
     непригоден для точечной правки владельцем). Гейт: `email == owner_email`
     заявки ИЛИ `requireLabAccess` (сотрудник лабы/admin+). Валидирует
     присланный показатель по `determinable_indicators` метода — 400 при
     несовпадении. Гвард «только если ещё не задан» — 409
     `"целевой показатель уже задан — правка через справочник объектов"`,
     если `characteristics.target_indicators[method_id]` уже непусто (эта
     узкая дверь не даёт менять уже существующее значение — только закрывает
     пробел). Точечная запись через `jsonb_set(..., '{target_indicators,
     <method_id>}', ..., true)` — не трогает остальные поля characteristics
     (в отличие от общего PATCH). После успешной записи — вызывает
     `recalcRequestMethod` (та же функция, что использует существующая кнопка
     «Пересчитать» в плагине); ошибку пересчёта не превращает в 500 (данные
     уже сохранены) — возвращает `{"ok": true, "warning": "..."}`.
  2. **4-й вид вывода «Справка»** (`ShowInHelp`, `results.go`;
     `showInKind`/`filterBlocksForKind`/`templateKindFromQuery`/`docTitle`,
     `protocol.go`) — `template=help` на `POST /requests/{id}/protocol`.
     Появился, т.к. подсказка веб-портала над «Не соответствует» раньше
     ошибочно переиспользовала `ShowInExcerpt` (другое по смыслу назначение —
     «выписка»); теперь у неё свой независимый флаг, конфигуратор метода
     (`sbe-lims`) получил 4-й чекбокс.
  - **Задеплоено на VDS** (`docker compose up -d --build lab`, health OK).
    **`backend` НЕ перенесён в `main`** в этой сессии — по прямому решению
    пользователя (главная ветка отдаёт то, что было до этой правки; версия
    плагина — 1.0.4b, суффикс до отдельной команды на перенос).
  - `go build ./...`/`go vet ./...`/`go test ./...` — чисто. Живое
    CDP-тестирование (см. `sbe-web/AGENTS.md`) прогнало сценарий целиком:
    форма → выбор показателя → POST → пересчёт → подсказка «Справка» на
    обновлённом «Не соответствует» — 0 ошибок консоли.

- **2026-09-04 — DELETE проектов/групп (владелец или admin+); автоопределение «Результат»/«Соответствие».**
  Две задачи пользователя.
  1. **`DELETE /api/lab/projects/{id}`** (`projects.go`, `handleDeleteProject`) и
     **`DELETE /api/lab/groups/{id}`** (`groups.go`, `handleDeleteGroup`) — не
     существовали вовсе до этой сессии. Гейт — тот же owner-or-admin, что уже
     был у `PATCH`/группового `groupOwnerChecks`. Перед удалением — подсчёт
     блокирующих ссылок (`requests.project_id`/`projects.parent_id` для
     проекта; `requests.group_id`/`projects.group_id` для группы —
     `group_members` не блокирует, каскадится сам) — при наличии ссылок 409 с
     понятным русским сообщением (новый хелпер `ruPlural` для склонения
     заявка/заявки/заявок). FK в схеме без `ON DELETE` — сырой `DELETE`
     упал бы ошибкой Postgres, теперь заранее понятное сообщение.
  2. **Автоопределение «Результат»/«Соответствие»** — новая
     `resolveResultCompliance(cfg)` (`results.go`, рядом с
     `aggregatedAttributeIDs`): вместо привязки к конкретным названиям
     атрибутов (те произвольны, задаются автором метода) — находит правило
     классификации, сравнивающее с `target_indicator` заявки, и среди его
     subjects берёт ГЛАВНЫЙ (agregated-level input) — его `input_attribute_id`
     = «Результат» (сырая оценка, напр. "Г4"), `output_attribute_id` =
     «Соответствие» ("Соответствует"/"Не соответствует"/"Не оценивается").
     Структура подтверждена на живых конфигах ГГ (6 subjects — 1 агрегированный
     + 5 деталей по под-показателям, берётся только агрегированный)/ГВ/РП —
     везде одна и та же форма. `requests.go`: `Request` += `Result`/
     `Compliance` (json `result`/`compliance`), `enrichResultCompliance` —
     батч-запрос `aggregated_results WHERE calculation_type='formula_aggregated'
     AND request_id = ANY($1)` (не N+1) + кэш `MethodConfig`/пары атрибутов по
     `method_id`, вызывается один раз внутри `loadVisibleRequests` — покрывает
     и `GET /requests`, и `/sync/pull` разом. Используется только веб-версией
     (список заявок, секции «Результат»/«Соответствие» + подсказка с кратким
     блоком `ShowInExcerpt` для «Не соответствует» — см. `sbe-web/AGENTS.md`);
     Obsidian-плагины эти поля не читают.
  - Сверено на боевых данных: заявка 1378 (метод ГГ) — `combustibility_group=
    "Г4"`, `target_group_compliance="Не соответствует"` — именно агрегированная
    пара выбирается верно, не один из 5 второстепенных под-показателей.
  - `go build ./...`/`go vet ./...`/`go test ./...` — чисто.

- **2026-09-04 — Настройки лаборатории открыты для lab_admin; оповещения о поверке стали per-lab.**
  Прямой запрос пользователя: «настройки лаборатории должны быть полностью
  доступны администратору лаборатории, а не только суперадмину» + «у каждой
  лаборатории могут быть свои сроки и свои получатели уведомлений».
  - **`PATCH /api/lab/labs/{id}` (`references.go`, `handleUpdateLab`)**: был
    буквально `requirePerm("superadmin")` — даже app-admin не проходил.
    Роут снижен до `requirePerm("editor")`, внутри хендлера —
    `requireLabAdminOf(ctx, email, id)` (тот же паттерн, что уже был у
    `handleSetLabMember`) — своя лаба редактируется её lab_admin ИЛИ
    app-admin+; чужая лаба лабе lab_admin недоступна (403).
  - **`GET/POST /api/lab/equipment-notify-settings` (`equipment_notify.go`,
    `main.go`)**: были `requirePerm("admin")` — без учёта `lab_members`.
    Роуты снижены (`viewer`/`editor`), внутри — новый `requireAnyLabAdmin`
    (`lims_refs.go`) — app-admin+ ИЛИ lab_admin хотя бы одной лабы (настройки
    ещё не были по-настоящему per-lab на момент первого прохода правки).
  - **Оповещения стали per-lab**: `equipment.lab_id` (новая nullable колонка
    — оборудование раньше не имело привязки к лабе вовсе; `equipment` CRUD
    в `lims_refs.go` принимает `lab_id`). `equipment_notify_settings`
    перестроена с одной строки `id=1` на `lab_id BIGINT PRIMARY KEY DEFAULT
    0` — `lab_id=0` резервируется под общие/дефолтные настройки (fallback
    для оборудования без своей лабы и для лабы без своего переопределения).
    `handleGetEquipmentNotifySettings` при отсутствии строки под конкретный
    `lab_id` отдаёт строку `lab_id=0` с `configured:false`;
    `handleSetEquipmentNotifySettings` поддерживает `reset:true` (DELETE
    строки лабы — откат на общие) и различает гейт по `lab_id`: `0` —
    только app-admin+ (правит не «общие», а буквально «дефолт для всех»,
    не привязан ни к одной лабе), `>0` — `requireLabAdminOf` (по образцу
    `handleUpdateLab`). `checkEquipmentNotifications` (фоновая проверка раз
    в 6ч) больше не читает одну глобальную строку настроек — грузит все
    строки `equipment_notify_settings` в карту по `lab_id`, резолвит для
    каждого прибора его эффективные настройки (свои у лабы или общие),
    затем применяет каскад порогов (`daysLeft <= day` для каждого
    настроенного порога, как и раньше) и дедуп по (`equipment_id`, `day`,
    `email`) — семантика не менялась, только источник конфига стал per-lab.
  - **Живой инцидент при первом деплое (2026-09-04)**: предположение
    «таблица `equipment_notify_settings` ещё не деплоилась» (со ссылкой на
    более раннюю запись в этом файле от 2026-09-03) оказалось неверным для
    боевой БД — таблица со старой схемой (`id INT PRIMARY KEY DEFAULT 1`,
    одна строка) уже была на VDS, задеплоена транзитом при переносе v1.0.1
    из `backend` в `main` (запись «main синхронизирован», см. `sbe-lims/
    AGENTS.md`). `CREATE TABLE IF NOT EXISTS` с новой схемой (`lab_id`)
    поэтому был no-op — колонка `lab_id` не появлялась, контейнер `lab`
    падал в рестарт-цикл (`column "lab_id" of relation
    "equipment_notify_settings" does not exist`). Исправлено: явный `DO $$`
    guard в `main.go` — если есть колонка `id` и нет `lab_id`, переименовать
    и перенести строку `id=1` в `lab_id=0`; идемпотентно (на свежей или уже
    мигрированной базе колонки `id` нет — блок молча пропускается).
    Пересобрано и передеплоено успешно вторым заходом, health `{"status":"ok"}`,
    существующая строка настроек (`enabled=false, days='30,14,7'`) сохранена
    под `lab_id=0`. Урок: не полагаться на текстовое описание в AGENTS.md о
    статусе деплоя без прямой проверки живой схемы (`\d table`) перед тем,
    как менять `CREATE TABLE` вместо аккуратной ALTER-миграции.
  - `go build ./...`/`go vet ./...` EXIT=0.

- **2026-09-03 — «Просмотр от лица роли» (веб) + три фикса видимости заказчика/группы.**
  - **«Просмотр от лица роли»** (по прямому запросу пользователя): заголовок
    `X-View-As-Role: viewer|editor|admin` — только для реального `superadmin`,
    только `channel=web`, только на роль не выше уже клэмпнутой (`admin` —
    веб никогда не даёт `superadmin`). Реализовано ВНУТРИ `effectiveRole()`
    (`jwt.go`) — единая точка, от которой зависят и `requirePerm`-гейт, и вся
    видимость данных внутри обработчиков, поэтому симуляция ограничивает
    реально всё, а не только вёрстку. `rawRole()` — реальная роль без
    подмены, для `handleMyPermission` (`real_role` в ответе — иначе
    суперадмин, включивший просмотр как viewer, терял бы сам переключатель).
    E2E на реальном суперадмине: 581 видимая заявка как admin → 18 как
    viewer (ровно те, что реально принадлежат этому email).
  - **`requireMinRoleForWebChannel`**: смена статуса заявки
    (`/requests/{id}/status`, `/kanban-move`) для editor через веб запрещена
    — те же роуты через Obsidian-плагин (`channel=plugin`) работают как
    раньше. Кнопки статуса в вебе остаются видимыми для editor, но
    неактивными (UI), сервер — финальный страж.
  - **`requireLabRead` (`lims_refs.go`)**: раньше проверял ТОЛЬКО членство в
    `lab_members` (отдельный список штатных сотрудников) — заказчик
    (`owner_email`) и участник группы заявки видели её в списке, но получали
    403 при попытке открыть результаты/протокол/экспорт. Добавлена та же
    видимость, что уже используется для списка заявок (`requestVisible`).
    Заодно `protocol`/`export.xlsx` понижены с `editor` до `viewer` на
    роуте (main.go) — viewer раньше не мог даже дойти до `requireLabRead`.
  - **`handleListLabs` (`references.go`)**: та же болезнь — список
    лабораторий для не-admin строился только из `lab_members`, поэтому
    название лаборатории СВОЕЙ видимой заявки не резолвилось на клиенте
    (показывался голый `lab_id`). Добавлена видимость по владению/группе
    видимых заявок.
  - Все четыре фикса проверены E2E на реальном пользователе (создание
    тестового устройства/ключа `channel=web`, удалены после проверки).

- **2026-08-29 — WP8: журнал изменений заявки/результатов.** Спека
  (`docs/superpowers/specs/2026-08-29-sbe-lims-audit-log-design.md`) и план
  (`docs/superpowers/plans/2026-08-29-sbe-lims-audit-log-plan.md`) написаны и
  одобрены пользователем в этой же сессии, реализовано сразу следом.
  - **Схема**: одна таблица `request_audit_log` (не две — единый
    хронологический список без merge-sort на клиенте), разреженные колонки:
    `kind='status'` использует `old_status`/`new_status`, `kind=
    'result_created'|'result_updated'` использует `method_id`/`series_num`/
    `values_before`/`values_after` (JSONB, полный снимок, не per-field diff —
    решение пользователя, узкий охват).
  - **Новый файл `audit_log.go`**: `logStatusChange` (не пишет строку при
    `old==new` — вынесено в чистую `shouldLogStatusChange`, юнит-тест без БД),
    `logResultSave` (`who==""` → не логировать вовсе — см. ниже про recalc-all;
    kind по чистой `resultSaveKind(before)`), `handleListAuditLog` (`GET
    /requests/{id}/audit-log`, та же видимость, что у `handleListSentEmails` —
    `requireLabRead`, newest-first, без пагинации).
  - **Точки записи статуса** (все три места, что меняют `requests.status`):
    `handleSetRequestStatus` (`requests.go`), Kanban-move (`kanban.go`), sync
    push (`sync.go`, `pushUpdate` — офлайн-правка клиента, синхронизированная
    позже, тоже реальная смена статуса пользователем, залогирована наравне с
    остальными путями). Везде — сразу после успешного `UPDATE`, `who =
    currentEmail(r)`/`email` пуша.
  - **Точка записи результатов** — ВНУТРИ `saveResultSeries` (`results.go`),
    единственной общей функции для HTTP create-result, email-ingestion и
    инструмент-буфера: новый `SELECT values ... WHERE series_num=$3` ДО
    апсерта даёт снимок "до" (`nil`, если серии ещё нет — `result_created`),
    `logResultSave` вызывается после успешного апсерта со значениями "после"
    (уже с посчитанными формулами/классификацией, как реально лежит в БД).
  - **`handleCalculateSeries` vs `recalc-all`** — разделены явным параметром
    `who string` в `recalcRequestMethod` (`recalc_all.go`): HTTP-хендлер
    «Пересчитать» передаёт `currentEmail(r)` (реальное действие пользователя —
    логируется как `result_updated` на каждую серию), CLI `recalc-all`
    передаёт `""` (`logResultSave` тогда не пишет вовсе — системный массовый
    пересчёт, не действие человека, см. границы спеки).
  - `go build`/`go vet`/`go test` (новый `audit_log_test.go`:
    `shouldLogStatusChange`/`resultSaveKind`) — чисто. Задеплоено на VDS (`scp`
    + `docker compose build lab` + `up -d lab`), миграция прошла (таблица +
    индекс по `request_id, created_at DESC`), health ok.
  - **Живой E2E**: полный прогон `recalc-all` по всей БД (454 пары) на живых
    продакшен-данных — журнал остался **0 строк** до и после, подтверждает,
    что `who=""` действительно ничего не пишет даже при реальной нагрузке.
    **НЕ проверено этой сессией**: реальная запись через HTTP-пути (смена
    статуса в UI/Kanban, сохранение серии, «Пересчитать») и чтение через новый
    UI «История» (sbe-lims/sbe-requests) — нет валидного JWT для скриптового
    вызова этих эндпоинтов извне контейнера; пользователю стоит сменить статус
    реальной/тестовой заявки и открыть «История» в карточке, чтобы подтвердить
    весь путь целиком.

- **2026-08-29 — исходящая почта переведена на аутентифицированную отправку
  через тот же внешний ящик, с которого принимаются заявки.** Живая жалоба:
  письма через локальный exim-релей с самоподписанным сертификатом
  (`noreply@epyur.fvds.ru`, изначальная схема WP2, `host.docker.internal:25`)
  в ряде случаев попадали в спам. `sendMailWithAttachment` (`outbound_email.go`)
  теперь аутентифицируется через `smtp.PlainAuth` теми же `LAB_MAIL_LOGIN`/
  `LAB_MAIL_PASSWORD`, что уже используются для ЧТЕНИЯ почты
  (`email_ingest.go`) — реальный провайдер (Yandex) с валидным сертификатом/
  SPF/DKIM вместо локального релея. Дефолты (если `LAB_SMTP_HOST`/`_PORT` не
  заданы) — `smtp.yandex.ru:587` (STARTTLS); `from` по умолчанию — тот же
  логин, если `LAB_SMTP_FROM` не задан.
  - **docker-compose.yml** (сервис `lab`): `LAB_SMTP_HOST: host.docker.internal`
    → `smtp.yandex.ru`, `LAB_SMTP_PORT: "25"` → `"587"`, `LAB_SMTP_FROM:
    ${SMTP_FROM}` → `${LAB_MAIL_LOGIN:-}` (тот же логин, не отдельная
    переменная), `LAB_SMTP_SKIP_VERIFY: "1"` — удалена строка целиком
    (Yandex — настоящий сертификат, обходить проверку больше незачем).
    `extra_hosts: host.docker.internal:host-gateway` оставлен — не мешает,
    убирать не входило в объём этой правки.
  - `go build`/`go vet`/`go test` — чисто. Задеплоено на VDS (`scp` +
    `docker compose build lab` + `up -d lab`), health ok. **Живой E2E
    транспорта**: аутентифицированная SMTP-сессия к `smtp.yandex.ru:587`
    (STARTTLS + AUTH PLAIN теми же `$LAB_MAIL_LOGIN`/`$LAB_MAIL_PASSWORD`,
    что реально в контейнере) — `curl --url smtp://... --ssl-reqd --mail-from
    ... --mail-rcpt ... --user ...` изнутри контейнера `lab`, ответ сервера
    `250` (принято), `curl` exit 0 — тот же сетевой путь/порт/креды, что
    использует Go-код. Не проверено этой сессией: реальная отправка ЧЕРЕЗ
    сам Go-код (`handleSendRequestEmail`/авто-триггеры) и то, что письмо
    больше не попадает в спам у получателя — пользователю стоит нажать «✉
    Отправить письмо» на реальной/тестовой заявке и проверить входящие.

- **2026-08-29 — уведомление в LPITrack при переходе заявки в «В работе»;
  ручной адрес служебных писем per-лаба; фикс темы служебного письма.**
  Три связанных живых находки/запроса в одной сессии по итогам первого
  реального E2E исходящей почты (заявка 428/2026-ГВ):
  1. **Не баг**: письмо после завершения не ушло, т.к. `labs.auto_send_email`
     было выключено у лабы ЛПИ (`sent_emails` — 0 строк вообще, ни одной
     попытки за всю историю; логи `lab` за 6ч — ни одного упоминания
     outbound/email). Подтверждено пользователем: включил галочку в
     настройках лабы — письма пошли.
  2. **Новый триггер `triggerProcessingEmail`** (`outbound_email.go`,
     вызывается из `handleSetRequestStatus`/`handleKanbanMove` — тот же
     паттерн, что `triggerCompletionEmails`, на переход в `processing`
     вместо `completed`). Только в LPITrack (заказчику на этом этапе
     сообщать нечего), с email назначенного испытателя (`assigned_to`
     — в системе нет отдельного «имени», только email, тот же принцип
     идентификации, что и везде в проекте). Тот же переключатель
     `auto_send_email` (не отдельный флаг), тот же дедуп через
     `sent_emails` (новый `recipient_type="lpitrack_processing"`) — повторный
     переход в processing (напр. туда-обратно через received) не шлёт письмо
     ещё раз. Чистая функция `shouldAutoSendProcessing` вынесена для
     юнит-теста (по образцу `shouldAutoSend`).
  3. **`labs.service_email`** (новая колонка, ручной адрес служебных писем
     этой лабы) — живая жалоба: письмо ушло не на тот адрес (глобальный
     `LAB_LPITRACK_EMAIL` из `.env` не годился именно этой лабе). Новая
     функция `serviceEmailFor(labID)` — приоритет `labs.service_email`, пусто
     — фоллбэк на env-переменную (обратная совместимость). Использована и в
     `sendCompletionEmails` (дубль в LPITrack при completed), и в
     `triggerProcessingEmail` — единая точка резолва адреса. UI — новое поле
     в форме лабы (`lims-view.ts`, `service_email` + `Lab.service_email` +
     `syncService.updateLab`), рядом с чекбоксом `auto_send_email`. Адрес
     заказчика этого поля НЕ касается — как и раньше, берётся из
     `requests.owner_email`.
  4. **Тема служебного письма** — была `external_id=775`, не совпадала с тем,
     что пользователь видит в поле «Внешний идентификатор» (полный ключ
     легаси-трекера `LPIZAYAVKINAPRO-775`, восстанавливается на клиенте
     константой `EXTERNAL_ID_PREFIX`). Новая функция `legacyExternalKey`
     (обратная операция к `strings.TrimPrefix(ID, "LPIZAYAVKINAPRO-")` в
     `email_ingest.go`) — тема обоих служебных писем (completion-дубль и
     processing-уведомление) теперь `LPIZAYAVKINAPRO-<external_id>`. Тело
     письма не менялось (там `external_id=` остаётся как внутренняя
     техническая деталь текста, не тема).
  - `go build`/`go vet`/`go test`/`gofmt -l` (только реально изменённые
    файлы — репозиторий в целом содержит давние, не связанные с этой правкой
    CRLF/отступ-нюансы gofmt в файлах, которых эта сессия не касалась) —
    чисто. Задеплоено на VDS (`scp` + `docker compose build lab` + `up -d
    lab`), миграция `service_email` прошла, health ok.
  - **Не проверено живым E2E до конца** (нет времени в рамках этой сессии
    прогнать полный цикл received→processing→completed с реальным назначенным
    испытателем и новым `service_email`) — пользователю стоит: (а) указать
    правильный адрес в новом поле «Адрес служебных писем» карточки лабы,
    (б) перевести тестовую заявку в «В работе» и подтвердить, что письмо
    пришло на верный адрес с темой `LPIZAYAVKINAPRO-<N>` и именем испытателя
    в теле.

- **2026-08-29 — сверка статусов/дат заявок с внешней таблицей
  LPIZAYAVKINAPRO (Jira-выгрузка).** Прямой запрос пользователя: сверить все
  заявки с `C:\Users\adm\Downloads\LPIZAYAVKINAPRO_29-08.xlsx` (столбцы «Ключ»
  = external_id без префикса `LPIZAYAVKINAPRO-`, «Резолюция», «Дата начала»,
  «Дата завершения» — по одной строке на КАЖДЫЙ метод заявки, не на заявку
  целиком, т.к. в старой системе каждый метод — отдельная задача-тикет).
  Правило маппинга статуса: `Резолюция == "Решен"` → `status='completed'`,
  иначе (включая пустую резолюцию) → `status='new'` (единственный второй
  статус, реально используемый в БД на момент сверки — `processing` не
  занят ни одной заявкой). Даты — `created_at`/`completed_at` `requests`
  (единственные системные timestamptz-поля уровня заявки; НЕ путать с
  `exp_date`/`report_date`/`samples_in_date` — те текстовые, per-серия,
  заполняются испытателем при вводе результата).
  - Таблица: 757 строк, все уникальные external_id, 0 дублей/пустых ключей.
    Все 564 заявки нашей БД с непустым `external_id` нашли соответствие в
    таблице — **заявок «у нас есть номер, а в таблице нет» не найдено**.
  - Применено одной транзакцией (`BEGIN`/temp-таблица со всеми 757 строками
    таблицы/`UPDATE ... FROM`/`COMMIT`) после бэкапа
    (`pg_dump -t requests --data-only` →
    `/root/lab_requests_backup_before_lpiz_sync_20260829.sql` на VDS,
    не в git): **72 смены статуса** (65 `new→completed` — заявки реально были
    решены в старой системе, но статус в нашей БД не обновлялся; 7
    `completed→new` — обратный случай, у нас помечены завершёнными, а по
    таблице резолюции нет) и **558 из 564 синхронизаций дат** (в основном
    `completed_at` — раньше почти нигде не заполнялся, т.к. поле появилось
    позже исторических данных и не бэкфилилось). Один нюанс источника:
    external_id=652 — резолюция пустая (значит `status='new'`), но «Дата
    завершения» в таблице всё же заполнена (похоже на переоткрытую после
    закрытия задачу, тег `otkpvc` в исходных данных) — синхронизировано
    буквально как в таблице (`completed_at` установлен, `status='new'`), без
    доп. эвристик поверх явного запроса «синхронизировать... с указанной
    таблицей». 1 строка таблицы без «Дата начала» — `created_at`
    соответствующей заявки не тронут (COALESCE к текущему значению).
  - Итог по статусам: было 469 completed / 95 new → стало 527 completed / 37
    new (469+65-7=527, 95-65+7=37 — сходится). Точечно проверено на
    external_id 665/664/663/734/652 после применения — все поля совпадают с
    ожидаемым.
  - Только данные (UPDATE), код не менялся — задеплоенного кода это не
    касается.

- **2026-08-29 — фикс калибровочной кривой метода РП (заявка 286/2026-РП);
  массовый пересчёт всех заявок (`recalc-all`).** Живая жалоба пользователя:
  формула «Критическая плотность теплового потока» (`agg_flam_flow_density`,
  метод РП), предложенная ИИ-помощником формул, не считалась. Найдены и
  исправлены ДВЕ независимые причины:
  1. **Неверные имена параметров в самой формуле.** Формула была
     `interpolate(average_damage_length, xs, ys)` — но `xs`/`ys` нигде не
     существуют: точки калибровочной кривой подставляются в
     `FormulaEnv.Params` под именами `{calibration_attr_id}_xs`/`_ys`
     (`injectCalibrationCurves`, `calibration_curve.go`) — для метода РП это
     `heat_flow_curve_xs`/`heat_flow_curve_ys` (id калибровочного атрибута —
     `heat_flow_curve`). ИИ-помощник формул (`llm-assist.service.ts
     suggestFormula`) в промпт получает только обычные `input_parameters`
     метода — список `calibration_attributes` ему НЕ передаётся, поэтому он
     физически не мог знать реальное имя и придумал общее `xs`/`ys`. Это
     ограничение ИИ-помощника нигде раньше не было задокументировано —
     занесено сюда как известный пробел (нужно расширить промпт списком
     калибровочных атрибутов метода, чтобы ассистент писал имя
     `{id}_xs`/`{id}_ys` сам). Формула в БД (`methods.id=3`,
     `input_parameters`+`formulas`, атрибут `agg_flam_flow_density`) исправлена
     прямым SQL UPDATE на правильные имена.
  2. **Реальный баг бэкенда, независимый от (1).** `injectCalibrationCurves`
     вызывался ТОЛЬКО из `applyFormulas` (уровень серии) — из
     `applyAggregatedFormulas` (уровень заявки+метода) не вызывался вовсе. А
     КППТП сконфигурирован именно как `aggregated`-атрибут (считается из
     `average_damage_length`, который сам — среднее по сериям). Значит даже
     при правильных именах параметров формула бы не сработала — калибровочная
     кривая просто не подставлялась в `env` на агрегированном уровне. Фикс:
     `results.go` `applyAggregatedFormulas` — добавлен вызов
     `s.injectCalibrationCurves(ctx, requestID, methodID, 0, cfg, env)` перед
     `evalAggregatedFormulas` (equipmentID=0 → тот же best-effort
     auto-resolve через `resolveSingleMainEquipment`, что и на уровне серии,
     когда конкретная запись явно не указывает оборудование).
  3. **Новая CLI-команда `recalc-all`** (`recalc_all.go`, по прямому запросу
     «пересчитай все заявки») — проходит по каждой паре (request_id,
     method_id) из `measurement_results` и повторяет тот же порядок действий,
     что `handleCalculateSeries` для одной заявки. Ради этого
     `handleCalculateSeries` отрефакторен — его прежний инлайновый цикл
     вынесен в переиспользуемый `(s *Server) recalcRequestMethod(ctx,
     requestID, methodID) error`, чтобы HTTP-хендлер и массовый CLI-проход не
     дублировали одну и ту же логику. Ошибка формулы отличается от прочих
     ошибок через существующий `*formulaApplyError` (был объявлен в
     `results.go` — переиспользован, не продублирован).
  - **Проверено на живых данных**: `average_damage_length=310` →
    `interpolate` между калибровочными точками (300,7) и (400,5) даёт `6.8` —
    посчитано вручную, совпадает с результатом. `flame_spread_group="РП3"`,
    `target_flame_spread_group_compliance="Не соответствует"` — тоже
    досчитались (раньше отсутствовали, т.к. зависели от `agg_flam_flow_density`).
    `./mailers-lab recalc-all` прогнан по ВСЕЙ БД — 453 пары (заявка, метод),
    453 успешно/0 с ошибкой (ошибка формулы у ОДНОЙ пары не блокирует
    остальные — только логируется и пропускается). Все 19 заявок по методу РП
    в системе теперь имеют посчитанный `agg_flam_flow_density` (раньше — ни
    одной).
  - **Побочно замечено при массовом пересчёте (не чинилось в рамках этой
    записи)**: 268 заявок по методу ГГ логируют пропуск classification-правила
    `combustibility_group` из-за отсутствия `smoke_temp_combustibility_group`
    — то есть у них не считается ИТОГОВАЯ группа горючести целиком, не только
    температура дыма. Требует отдельного разбора (возможно, тот же класс
    проблемы — имя параметра/отсутствующая agg-формула, возможно —
    легитимно отсутствующие данные): не входило в объём этой жалобы (РП/286),
    решение по объёму — за пользователем.
  - `go build`/`go vet`/`go test` — чисто. Задеплоено на VDS (`scp` +
    `docker compose build lab` + `up -d lab`), health ok. Формула метода РП
    исправлена прямым SQL UPDATE на проде (по явному разрешению
    пользователя — деплой/SQL иначе блокировались классификатором
    разрешений auto-режима).

- **2026-08-26 — привязка оборудование↔оборудование; параметры калибровки в
  конфигураторе метода.** Три прямых запроса пользователя, продолжение записи
  ниже (v0.2.11) в той же сессии. Задеплоено на VDS, health ok.
  1. **`equipment_links`** (новая таблица, `main_equipment_id, auxiliary_equipment_id`,
     PK на паре, CHECK против самопривязки) — физическое прикрепление
     вспомогательного прибора к основному, ОТДЕЛЬНО и независимо от
     `method_equipment.role` (тот — видимость блока калибровки ДЛЯ МЕТОДА; этот —
     только группировка/отображение в общем списке оборудования). many-to-many —
     один вспомогательный прибор привязывается к нескольким основным (проверено
     E2E). Заметка: у `method_equipment.equipment_id` FK БЕЗ `ON DELETE CASCADE`
     (в отличие от `equipment_links`, где cascade есть на обеих сторонах) —
     удаление оборудования, всё ещё привязанного к методу, корректно отвечает
     409 (та же дисциплина, что у остальных справочников), но при E2E-очистке
     это нужно помнить: сначала отвязать от метода, потом удалять.
  2. **`GET /equipment-links`** — вся таблица одним запросом (не по одной
     единице оборудования) — клиент строит из неё оба множества («мои
     вспомогательные»/«я вспомогательное для») и «скрыть с верхнего уровня» за
     один проход, без N+1 на каждую карточку. `POST/DELETE
     /equipment/{id}/auxiliaries` — один и тот же вызов обслуживает оба
     направления UI (привязать вспомогательный к этому основному ИЛИ привязать
     этот вспомогательный к выбранному основному — разница только в том, чей id
     идёт в `{id}`, а чей — в `auxiliary_equipment_id`).
  3. **Параметры калибровки метода** — прямое продолжение записи ниже
     («калибровка проводится сотрудниками лаборатории... так же как результаты
     испытаний, далее добавим блок настроек калибровки»). Новые JSONB-колонки
     `methods.calibration_attributes` (проще `input_parameters` — только
     id/name/data_type, без fill_method/level/formula/aggregation: калибровочное
     значение всегда вводится вручную ровно один раз за запись журнала) и
     `methods.calibration_operator_form` (тип `MethodOperatorForm` переиспользован
     как есть — та же форма {fields:[{attribute_id,required}]}, что у обычных
     результатов). `handleUpdateMethodConfig` — тот же COALESCE-партиал паттерн,
     что у остальных полей конфига. `loadMethodConfig`/`handleListMethods`/
     `sync.go` pull — все три места разбора конфига метода (см. запись
     2026-08-21 ниже про этот же класс риска у presentation) обновлены синхронно
     в этом же коммите.
  4. **`equipment_calibrations`** — новые колонки `method_id` (чьи
     `calibration_attributes` применялись — оборудование может быть «Основное»
     сразу для нескольких методов, см. `method_equipment.role`),
     `amb_temp`/`amb_pres`/`amb_moist` (универсальные системные поля калибровки —
     тот же принцип, что `requests.amb_temp`/`amb_pres`/`amb_moist` у обычных
     результатов испытаний, см. sbe-lims `AGENTS.md`, «Правило: системные
     атрибуты» — одни и те же для ЛЮБОГО метода, не заводятся как
     calibration_attributes), `values` JSONB (значения calibration_attributes
     ВЫБРАННОГО метода, та же роль, что `measurement_results.values`).
     `recomputeCalibrationDates` не менялся — по-прежнему просто
     `MAX(calibrated_at)`/`+interval`, независимо от метода записи.
  5. **E2E на сервере** (тестовые equipment id 3/4, метод 1=ГГ временно получил
     тестовый `calibration_attributes`): создание main+auxiliary → привязка →
     подтверждена в `GET /equipment-links` → many-to-many (aux привязан ко ВТОРОМУ
     main) → отвязка → самопривязка корректно отклонена (400). Метод 1 временно
     получил `calibration_attributes=[{id:"deviation",...}]` → оборудование 3
     привязано к методу 1 с ролью main → добавлена запись калибровки с
     `method_id`+`values`+`amb_*` → `GET .../calibrations` вернул всё корректно,
     `last_calibration` пересчитан. **Тестовая конфигурация метода 1 (ГГ, реальный
     производственный метод) откачена обратно на `calibration_attributes: []`**
     сразу после проверки — временное состояние не оставлено. Тестовое
     оборудование удалено (сначала отвязано от метода — см. заметку в п.1 выше).
  6. `go build`/`go vet`/`go test` — чисто (новых юнит-тестов на этот раунд не
     добавлено — вся логика либо тривиальный CRUD/JSONB passthrough по
     существующим паттернам, либо БД-зависимый агрегат, уже покрытый классом
     проверки «живой E2E», см. соседние записи).

- **2026-08-26 — расширение «Оборудование» (эксплуатация/поверка/калибровка/
  методы/документация) + фикс безопасности write-роли на смену статуса заявки.**
  Спека: `docs/superpowers/specs/2026-08-26-sbe-lims-configurator-equipment-design.md`.
  Задеплоено на VDS (`docker compose up -d --build lab`), health ok.
  1. **Миграции**: `equipment` — 11 новых колонок (эксплуатация/поверка/калибровка,
     `last_calibration`/`next_calibration` существовали с первой миграции ЛИМС
     дормантными — теперь под управлением сервера); `method_equipment.role`
     ('main'/'auxiliary' на КАЖДОЙ связи отдельно — `is_required`, другая
     семантика, не тронута); новая `equipment_calibrations` (журнал: дата,
     результат, файл, кто внёс); `files.equipment_id`/`files.purpose` —
     переиспользование общей таблицы файлов для документации на оборудование
     (`purpose='equipment_doc'`) без отдельной таблицы.
  2. **`equipment_ext.go` (новый файл)**: `uploadEquipmentFileBytes` — тот же
     паттерн дедупа/S3-put/`file-redirect`, что `uploadFileBytes` (`files.go`,
     заявки), но владелец — equipment, не request (отдельная функция, не
     обобщение существующей — минимальный риск для уже проверенного пути заявок).
     `recomputeCalibrationDates` — `last_calibration = MAX(calibrated_at)`,
     `next_calibration = last + calibration_interval_months` (NULL без заданного
     интервала) — вызывается после КАЖДОЙ новой записи журнала, единственное
     место, где эти два поля пишутся.
  3. **Реальный баг, найденный на живом E2E (не юнит-тестами)**: `PATCH
     /equipment/{id}` падал с голой `{"error":"db error"}` на ЛЮБОМ запросе —
     `handleUpdateEquipment` пропустил `req.VerificationCertNumber` в списке
     аргументов `s.pool.Exec` (16 плейсхолдеров `$1..$16` в SQL, но передано
     только 15 значений — pgx отклонял весь вызов). Найдено сразу первым же
     живым тестом (`PATCH` с `calibration_interval_months`), исправлено,
     передеплоено, весь сценарий (интервал → запись журнала → пересчёт дат →
     сертификат/акт с номером-датой → скан → документация → отвязка метода)
     повторно проверен end-to-end — теперь чисто.
  4. **Фикс безопасности — `POST /requests/{id}/status`** (известный
     задокументированный пробел, был в этом файле с 2026-08-19): проверялась
     только видимость заявки (`requestVisible`), не право записи — участник
     группы без роли lab_operator/lab_admin/владельца теоретически мог сменить
     статус ЛЮБОЙ видимой ему заявки. Заменено на `existing.OwnerEmail == email
     ИЛИ requireLabAccess` — та же функция, что уже гейтит ввод результатов/
     расчёт этой же заявки (её собственный комментарий явно называл "статус" в
     списке защищаемых действий — только этот эндпоинт её не вызывал).
     **E2E на реальной заявке 1378**: неизвестный email → 403 (было бы 200 до
     фикса, заявка видна как completed); временный `lab_operator` лабы 1 → 200;
     статус возвращён в `completed` после проверки. Побочный эффект теста —
     `completed_at` заявки 1378 обновился на момент теста (было
     completed→processing→completed) — не восстанавливалось точное историческое
     значение (не было сохранено до теста), тестовые `lab_members`/оборудование
     удалены.
  5. Тесты: `TestParseOptionalDate` (различает "поле не передано" от "передано
     пустой строкой — очистить колонку"). `go build`/`vet`/`test` — чисто.
     Юнит-тестов на сами HTTP-хендлеры оборудования/статуса нет (в проекте нет
     инфраструктуры для мока БД — см. другие записи) — проверено живым E2E,
     воспроизводящим находку п.3 выше (тот класс проверки, который и должен был
     поймать баг раньше юнит-теста).

- **2026-08-26 — учётка почты email-приёма (`LAB_MAIL_*`) теперь настраивается
  из плагина sbe-lims (администратор), не только правкой `.env` на сервере.**
  Часть общей задачи по закрытию ревью безопасности (`plugins/secrev.md`, план
  `docs/superpowers/plans/2026-08-25-sbe-secrets-cup-plan.md`, раздел A1 —
  `LAB_MAIL_PASSWORD` был отмечен как отложенный, «ротация вручную»). Реализовано
  расширением общего механизма ЦУП (см. `sbe-core/auth-service/AGENTS.md`,
  запись 2026-08-26): новый `POST/GET /auth/apps/env` (admin) с белым списком
  разрешённых ключей на приложение (`env_admin.go`, для `lab` — все 6
  `LAB_MAIL_*`), очередь `app_env_pending`, применяет тот же хост-скрипт
  `secret-applier.sh`, что и `service_secret` — пишет `.env`, пересоздаёт
  контейнер `lab`. lab-service сам не менялся (конфиг как читался при старте
  через `os.Getenv`, так и читается — обновление применяется рестартом
  контейнера, не hot-reload). UI — `sbe-lims/src/ui/settings-tab.ts`, раздел
  «Приём результатов по email» (только admin/superadmin): переключатель
  включения, IMAP-сервер, логин, пароль (никогда не подтягивается обратно с
  сервера — только запись; пустое поле = «не менять»), интервал опроса, карта
  методов (JSON). Проверено end-to-end на сервере (тестовая заявка на смену
  `LAB_MAIL_POLL_INTERVAL_SECONDS` — значение появилось в `.env`, контейнер
  `lab` пересоздан, health ok, строка в `app_env_pending` помечена `applied`
  с обнулённым `value`).

- **2026-08-26 — фикс: `combustibility_group`/`target_group_compliance` не
  считались НИ ДЛЯ ОДНОЙ заявки метода ГГ (найдено на заявке 287/2026, id=1378).**
  Реальная находка при разборе жалобы «не считается target_group_compliance»:
  такого атрибута/правила у метода ГГ вообще не было (существовал только у
  ГВ) — но заодно вскрылся код-баг у УЖЕ существующей формулы
  `combustibility_group = min_grade(smoke_temp_combustibility_group,
  damage_degree_combustibility_group, agg_damage_degree_combustibility_group,
  combustion_time_group, burning_drops_group)` — все 5 аргументов являются
  ВЫХОДАМИ классификации, а `applyAggregatedFormulas` (`results.go`) считал
  формулы уровня `aggregated` (`evalAggregatedFormulas`) ДО классификации
  (`applyAggregatedClassification`) в рамках одного прохода — на момент
  вычисления `combustibility_group` ни один из 5 аргументов ещё не существовал
  в среде, DSL детерминированно падал с «параметр не найден», ошибка тихо
  логировалась и пропускалась (v0.2.8 fix) — цель навсегда оставалась
  неопределённой для ЛЮБОЙ заявки метода ГГ, не только 287/2026.
  - Фикс — `retryPendingAggregatedFormulas` (`results.go`): после
    `applyAggregatedClassification` формулы, чья цель ещё не в `result`,
    пересчитываются повторно с уже готовыми classification-значениями в
    `env.Params`. На живом пересчёте нашлась ЕЩЁ одна ступень зависимости —
    `target_group_compliance` (добавлен как раз в этой сессии) сам зависит от
    `combustibility_group`, который на первом проходе классификации ещё не
    существовал — понадобился ВТОРОЙ проход `applyAggregatedClassification`
    после retry формул (трёхуровневая цепочка classification→formula→
    classification). Оба прохода идемпотентны для уже решённых subjects.
  - `target_group_compliance` для метода ГГ добавлен вручную (append-only
    `UPDATE methods` — новый атрибут `level:aggregated, fill_method:
    classification` + правило классификации `combustibility_group` →
    `target_group_compliance`, сравнение с `kind:target_indicator` по тому же
    паттерну, что уже был спроектирован для ГВ, см. sbe-lims `AGENTS.md`,
    «Правило: системные атрибуты» и запись 2026-08-23 ниже).
  - Тесты: `TestRetryPendingAggregatedFormulasResolvesClassificationDependentFormula`,
    `TestRetryPendingAggregatedFormulasSkipsAlreadyResolvedTargets`,
    `TestThreeLevelDependencyChainNeedsSecondClassificationPass` (результат:
    `combustibility_group`) — все три через `applyRuleToSubjects`/
    `retryPendingAggregatedFormulas` напрямую, без БД. `go build`/`vet`/`test`
    — чисто. Задеплоено на VDS, health ok. Проверено на живых данных заявки
    1378: после пересчёта `aggregated_results` содержит и
    `combustibility_group: "Г4"`, и `target_group_compliance: "Не
    соответствует"` (целевая группа объекта — Г2, Г4 хуже — верно).

- **2026-08-24 — lab_admin: реальный делегированный админ своей лабы (не синоним
  lab_operator).** Найдено пользователем: у shoya.vs@tn.ru роль `lab_admin`
  (`lab_members`), но конфиг методов/«Сотрудники»/канбан-руководитель были
  недоступны — все admin-гейты проверяли только ГЛОБАЛЬНУЮ роль
  (`lab_permissions`), у которой не было персональной строки (только
  `lab_common_access=editor` по умолчанию). ЗАДЕПЛОЕНО на VDS, health ok.
  - Новые `requireLabAdminOf(email, labID)`/`requireLabAdminOfAny(email,
    labIDs)`/`requireLabAdminOfAll(email, labIDs)` (`lims_refs.go`) —
    app-admin+ ИЛИ lab_admin соответствующей лабы(лаб). Применены: (a)
    `handleCreateMethod` — `OfAll` по запрошенным `lab_ids` (не привязать
    метод к чужой лабе); (b) `handleUpdateMethodConfig`/`handleDeleteMethod` —
    `OfAny` по ТЕКУЩИМ лабам метода (метод может принадлежать нескольким,
    достаточно администрировать одну; при смене `lab_ids` в PATCH — `OfAll` по
    НОВЫМ лабам); (c) `handleSetLabMember`/`handleRemoveLabMember` — `Of` по
    `lab_id` операции (lab_admin управляет ЛЮБОЙ ролью сотрудников своей лабы,
    включая назначение другого lab_admin — решение пользователя). Новый
    `methodLabIDs(methodID)` (`references.go`) — лабы одного метода без карты
    по всем методам (`loadMethodLabsMap`).
  - Route-гейты `POST /methods`, `PATCH/DELETE /methods/{id}`, `POST/DELETE
    /lab-members` ослаблены `requirePerm("admin")` → `requirePerm("editor")`
    (`main.go`) — реальная проверка теперь внутри хендлера (тот же паттерн,
    что уже был у `kanban-move`/`lab-members?lab_id=` read).
  - `canApplyKanbanMove` (`kanban.go`) — lab_admin ИМЕННО этой лабы теперь
    проходит в "свободную" ветку руководителя (было — синоним lab_operator).
    Новый тест `TestCanApplyKanbanMoveLabAdminActsAsLabHead`.
  - `go build`/`vet`/`test` — 10/10 зелёных, без регрессий существующих. См.
    также `sbe-lims/AGENTS.md` (v0.2.4, клиентская часть — «Методы»/
    «Сотрудники»/inline-редактирование роли).

- **2026-08-24 — Kanban-доска «Очередь лаборатории» (sbe-lims): новый `kanban.go`,
  `assigned_to`/`completed_at` на `requests`, `lab-members` открыт для чтения любому
  участнику лабы.** ЗАДЕПЛОЕНО на VDS (`docker compose up -d --build lab`), миграция
  подтверждена (`\d requests`), health `{"status":"ok"}`.
  - **Модель**: `requests.assigned_to TEXT NOT NULL DEFAULT ''` (email испытателя,
    `lab_members.email`) + `requests.completed_at TIMESTAMPTZ` (момент перехода в
    `completed`, НЕ `updated_at` — основа 10-рабочедневного окна показа в колонке
    "Завершённые" на клиенте). Оба поддерживаются во ВСЕХ трёх местах записи
    `requests.status` — новом `handleKanbanMove`, легаси `handleSetRequestStatus`
    (`requests.go`, использует и sbe-requests) и `pushUpdate` (`sync.go`,
    offline-синхронизация) — иначе окно работало бы непредсказуемо в зависимости от
    того, кто/как поменял статус.
  - **`POST /requests/{id}/kanban-move`** (новый файл `kanban.go`) — единственная
    точка входа для Kanban-доски (и drag-and-drop, и контролов в детали заявки).
    `canApplyKanbanMove` (чистая функция, юнит-тестируется без БД):
    1. Глобальная роль admin/superadmin ("руководитель лабы" в терминах задачи) —
       разрешено всё.
    2. `lab_operator`/`lab_admin` ИМЕННО этой лабы ("испытатель") — либо забирает
       СЕБЕ неназначенную заявку из `new` (`oldAssignedTo==''`, `newAssignedTo==
       actorEmail`, `newStatus=='received'` — самозабор, уточнено пользователем
       отдельным вопросом уже после согласования исходного текста задачи, где
       назначение было только прерогативой руководителя), либо двигает СВОЮ уже
       назначенную карточку между `received`/`processing`/`completed` (не может
       переоткрыть завершённую, не может тронуть чужую/неназначенную никаким иным
       путём, не может сам поменять `assigned_to`).
    3. Остальные — 403.
    Авторизация легаси `POST /requests/{id}/status` СОЗНАТЕЛЬНО не ужесточена (её же
    использует sbe-requests для смены статуса владельцем заявки — риск регрессии).
  - **`GET /lab-members?lab_id=`** — без параметра поведение не изменилось (полный
    список, только admin, используется «Настройками» sbe-lims); с параметром —
    ростер ОДНОЙ лабы, доступен ЛЮБОМУ её участнику (`lab_operator`/`lab_admin`/
    `lab_auditor`), не только admin — испытателю нужно видеть состав всех ячеек
    колонок 2/3, не только свою.
  - Тесты: `kanban_test.go` — 10 юнит-тестов `canApplyKanbanMove`/
    `normalizeKanbanTarget` (свобода руководителя, запрет переназначения, движение
    своей карточки, запрет чужой/неназначенной, запрет забрать из "новых"/
    переоткрыть завершённую, самозабор разрешён/запрет забрать для другого,
    неучастник лабы отказан). `go build`/`vet`/`test` — все зелёные, без регрессий
    существующих тестов.

- **2026-08-24 — 3 доработки протокола по запросу пользователя: центрирование/
  границы таблиц, статические таблицы + выравнивание, верхние/нижние индексы; плюс
  фикс битых DOCX и новый Excel-экспорт.** Часть общего списка из 6 задач (остальные
  3 — целиком на стороне плагинов, см. `sbe-lims`/`sbe-requests` `AGENTS.md`).
  ЗАДЕПЛОЕНО на VDS, health ok.
  1. **Таблицы результатов — центрирование + границы.** HTML (`protocolHTML`,
     `<style>`) — добавлен `text-align:center` на `td,th` (границы уже были).
     DOCX (`renderTableDocx`) — новый `docxCenteredParagraph`, применён к
     заголовку и данным каждой ячейки.
  2. **Статические таблицы в тексте + выравнивание абзаца.** `RichNode.Align`
     (""/"center"/"right"/"justify" — OOXML называет "justify" → "both",
     `docxAlignPPr`/`htmlAlignAttr`) на paragraph/heading. Новый
     `RichNode.Type="static_table"` с `Rows [][][]InlineNode` (строка → колонка →
     inline-содержимое ячейки) — пользовательская таблица вне данных серий,
     отдельный рендер `renderStaticTableHTML`/`renderStaticTableDocx` (переиспользует
     `renderInlineHTML`/`renderInlineDocxRuns` на ячейку, НЕ переиспользует
     `renderTableHTML`/`renderTableDocx` — те привязаны к `TableColumn`/сериям).
  3. **Верхние/нижние индексы.** `InlineNode.Sup`/`.Sub bool` — в HTML оборачивание
     в `<sup>/<sub>` (`renderInlineHTML`), в DOCX — `<w:vertAlign w:val=
     "superscript|subscript"/>` в `<w:rPr>` прогона (`renderInlineDocxRuns`).
  4. **Баг (найден пользователем при проверке): скачанный DOCX не открывался в
     Word, "ошибка открытия/повреждённый файл".** Причина — в hand-rolled
     `protocolDocx` отсутствовала ОБЯЗАТЕЛЬНАЯ OPC-часть пакета `_rels/.rels`
     (Relationship Type=officeDocument → `word/document.xml`) — без неё Word
     считает пакет невалидным независимо от корректности самого
     `word/document.xml`. Добавлены `_rels/.rels` + `word/_rels/document.xml.rels`.
     Новый тест `TestProtocolDocxIsValidOOXMLPackage` — распаковывает zip и
     XML-валидирует КАЖДУЮ часть пакета (не только `word/document.xml`
     строковым сравнением, как все прежние тесты, — тот класс проверки, который
     И ДОЛЖЕН БЫЛ поймать этот баг раньше).
  5. **`GET /requests/{id}/export.xlsx`** (новый `export.go`) — таблица всех данных
     заявки: лист "Серии" (строка на серию, столбцы по `input_parameters`) + лист
     "Агрегаты и статистика" (по решению пользователя — не только серии, полный
     набор). Зависимость `github.com/xuri/excelize/v2 v2.9.0` (тот же паттерн, что
     `agent-service/files.go`), добавлена в `go.mod`/`go.sum`.
  - DSL/лексер и модель `dsl.go`/`results.go` не менялись в этом раунде (см. запись
    ниже про живое тестирование ГВ — она про другой набор находок).
  - `go build`/`vet`/`test` — зелёные, включая новые тесты центрирования/
    static_table/align/sup-sub/OOXML-валидности.

- **2026-08-23/24 — живое тестирование ГВ вскрыло 3 независимых бага классификации/
  формул + добавлен `PATCH /objects/{id}`.** Все три ЗАДЕПЛОЕНЫ на VDS
  (`docker compose up -d --build lab`), health `{"status":"ok"}` после каждого.
  1. **Классификация никогда не видела агрегированные входы** —
     `applyClassification` вызывалась только с values ОДНОЙ серии; subject вида
     "agg_flam_flow_density → flammability_group" (оба уровня "aggregated") не
     мог совпасть НИКОГДА, ни при одном вызове, — агрегированное значение просто
     не существует в per-series values. Исправлено: два прохода —
     `applyRuleToSubjects(..., aggregatedIDs, wantAggregated)` — обычный (per-series)
     и новый `applyAggregatedClassification` (вызывается из `applyAggregatedFormulas`
     после вычисления формул уровня "aggregated", видит уже посчитанные значения
     того же прохода). Тесты: `TestApplyRuleToSubjectsAggregatedOutputRequiresAggregatedPass`.
  2. **DSL не понимал двойные кавычки** — только одинарные; формула
     `target_group_compliance` (написана с `"..."`, привычка из большинства
     языков) валилась с "неожиданный символ '\"'" на каждом расчёте. Лексер
     (`dsl.go`) теперь принимает оба вида кавычек, закрывающая — та же, что
     открывающая. Тест: `TestDSLDoubleQuotedStrings`,
     `TestDSLRealGVTargetGroupComplianceFormula` (сама формула из БД).
  3. **`deriveFormulasFromAttributes` подхватывала устаревшие `.formula`/
     `.aggregation`** — при переключении `fill_method` через конфигуратор
     (напр. "Формула" → "Классификация") эти поля не чистились, только
     скрывались из UI; сервер ориентировался лишь на "поле не пусто", игнорируя
     fill_method, поэтому старая формула продолжала молча исполняться наравне с
     новым правилом классификации — и, ошибаясь на кавычках (баг 2), обрывала
     ВЕСЬ `applyAggregatedFormulas` целиком, включая исправные формулы того же
     метода (`agg_flam_flow_density`). Теперь оба case в свиче проверяют
     `fill_method` явно. Тесты:
     `TestDeriveFormulasFromAttributesIgnoresStaleFormulaAfterFillMethodSwitch`,
     `TestDeriveFormulasFromAttributesIgnoresStaleAggregationAfterClassificationSwitch`.
  4. **`PATCH /api/lab/objects/{id}`** (новый, `references.go`/`main.go`) — у
     объектов исследования не было НИКАКОГО способа обновления, только
     `POST /objects` (создание). sbe-requests при редактировании заявки с уже
     привязанным объектом был вынужден каждый раз создавать новый объект — старый
     оставался ни к чему не привязанным навсегда (найдено на живом кейсе:
     целевой показатель осел в новом объекте, заявка продолжала смотреть на
     старый — классификация не находила целевой показатель, хотя пользователь
     его ввёл). `characteristics` заменяется ЦЕЛИКОМ, не мержится (клиент всегда
     собирает объект из состояния формы, не присылает частичный diff).
  - Все найдено пользователем через живое тестирование ГВ с реальными email-
    данными (см. запись выше про системные атрибуты) — не гипотетические баги.

- **2026-08-23 — системные атрибуты заявки** (испытатель/даты/условия среды при
  испытании — универсальные для ЛЮБОГО метода, не per-method `MethodAttribute`).
  ЗАДЕПЛОЕНО на VDS (`docker compose up -d --build lab`), новые колонки/FK
  подтверждены `\d requests` на сервере, health `{"status":"ok"}`.
  - Найдено при проверке синонимов метода ГВ по запросу пользователя (загрузить
    пример данных из `mail_records.jsonl`, папка Flam): `amb_temp`/`amb_pres`/
    `amb_moist`/`exp_date` были заведены СВОИМИ атрибутами метода ГВ, хотя эти поля
    несёт КАЖДОЕ письмо-результат (Comb/Flam/FlamProp, см. `json_attr.md`)
    независимо от метода; `flam_inventor`/`flam_rep_date`/`flam_date_material_in`
    канонизировались (`canonicalFieldNames`) в `inventor`/`report_date`/
    `samples_in_date`, но у ГВ вообще не было атрибута-адресата — данные попадали
    бы в `values` как "сирота". Решение пользователя: "инвентор он системный...
    заведи эти атрибуты как универсальные, так же как например «Наименование
    материала»" — полное правило и три поверхности (плейсхолдер/справка
    конфигуратора/форма испытателя) см. sbe-lims `AGENTS.md`, «Правило: системные
    атрибуты».
  - `main.go`: новые колонки `requests.inventor_id` (FK → `inventors`, `ON DELETE
    SET NULL`), `report_date`/`samples_in_date`/`exp_date`/`amb_temp`/`amb_pres`/
    `amb_moist` (все TEXT, nullable).
  - `requests.go`: `Request` — 7 новых полей. Заодно устранена реальная угроза
    расхождения (тот же класс риска, что раньше нашли у `presentation` —
    `loadRequest`/`visibleRequestsQuery` × 2 держали ТРИ независимые копии одного
    и того же списка колонок) — вынесены в `requestColumnsSQL` + `scanRequestRow`,
    единая точка для всех трёх SELECT.
  - `email_ingest.go`: `systemRequestFields` — множество канонических имён (после
    `resolveResultKey`), которые относятся к ЗАЯВКЕ, не к методу; `applyResultPayload`
    теперь разделяет payload на `values` (атрибуты метода) и `sysFields`, последние
    уходят в новый `applyRequestSystemFields` (UPDATE `requests.*`, а не JSONB
    серии). `inventor` резолвится в `inventor_id` ТОЧНЫМ совпадением имени по
    `inventors.name` — не найден → предупреждение в лог, `inventor_id` не пишется
    (не создаём испытателя автоматически, справочник ведёт лаборатория через
    `/inventors`).
  - `protocol.go`: `resolveSystemPlaceholder` — 7 новых case; `placeholderCtx`
    получил `inventorName` (резолвится ОДИН раз в `buildProtocol`, не на каждый
    плейсхолдер).
  - Тесты: `TestSystemRequestFieldsCoversUniversalConcepts` (email_ingest_test.go)
    — сверяет ВСЕ raw-имена из реальных писем (Comb/Flam/FlamProp) с
    `systemRequestFields`, отдельно проверяет, что `additional_info`/`substrate`/
    `mounting_method` (те же ИМЕНА полей у разных методов, но метод-специфичное
    СОДЕРЖАНИЕ) туда не попали; `TestResolveSystemPlaceholder`/`testCtx` —
    покрытие 7 новых плейсхолдеров.
  - `go build`/`go vet`/`go test` — чисто до и после деплоя.

- **2026-08-23 — блоки rich-text (заменили секции от 2026-08-22), рендер HTML+DOCX
  по AST, колонка `series_no`. ЗАДЕПЛОЕНО на VDS (`docker compose up -d --build lab`),
  health `{"status":"ok"}`.**
  - Пользователь отверг секции как неподходящую модель: "редактор не функциональный...
    нужно сделать редактор в котором пользователь будет выбирать не показатели...
    а блоки информации" — эталон (реальный полный протокол с реквизитами/
    юридическим футером/описаниями, не только таблицами). Согласовано: визуальный
    (WYSIWYG) редактор с чипами-плейсхолдерами; DOCX поддерживает форматирование
    (жирный/заголовки) сразу.
  - `results.go`: `DocumentBlock{ID,Title,Content []RichNode,ChartID,ShowInUI/Excerpt/Protocol}`,
    `RichNode` (paragraph/heading/bullet_list/table), `InlineNode` (text с bold/italic,
    или placeholder: `Source` system|attribute, `AttributeID`, `Agg` — обязателен для
    атрибута уровня experiment вне таблицы). `TableColumn.Kind` — `""`/`"attribute"`
    (обычная) или `"series_no"` (номер серии по порядку; раньше жёстко prepend-илась
    сервером первой колонкой без права пользователя её убрать/переместить —
    убрано в пользу обычной колонки в списке).
  - **`parseMethodPresentation`** — легаси-фолбэк теперь на ДВА шага назад без
    SQL-миграции: плоский `{"fields":[...]}` (до 2026-08-21) и секции
    `{"sections":[...]}` (2026-08-22, жили меньше суток) оба конвертируются в
    блоки на лету; обе ветки ПРЕПЕНДЯТ колонку `{Kind:"series_no"}` первой —
    сохраняет старое implicit-поведение для легаси-данных, которые сами не могли
    её задать. Все 3 места разбора (`loadMethodConfig`, `handleListMethods`,
    `sync.go` pull) продолжают звать эту единую функцию.
  - `protocol.go` — полностью переписан: `renderInlineHTML`/`renderNodeHTML`/
    `renderTableHTML` и DOCX-аналоги рендерят по AST; заголовки в DOCX — прямое
    форматирование прогона (`<w:b/>`+`<w:sz>`), НЕ именованный стиль (нет
    `styles.xml`); bullet_list — префикс "• " текстом (без `<w:numPr>`/
    `numbering.xml`, упрощение v1). **Регресс от секций**: секции для
    `template=protocol` молча добирали несконфигурированные атрибуты алфавитным
    хвостом "Прочие показатели" (гарантия "протокол не теряет данные") — у блоков
    этой гарантии нет, документ полностью авторский. Не восстановлено намеренно.
  - `handleProtocol` — новый параметр `?format=html|full` (по умолчанию `full`):
    `html` не строит DOCX (быстрее для карточки результатов/предпросмотра).
    **`handleShortView`/`buildShortView` (`GET .../short-view`) удалены** — клиенты
    (sbe-lims, sbe-requests) теперь вставляют `html` из `protocol?template=ui&format=html`.
  - `buildProtocol` расширен: `SELECT` объекта теперь тянет `characteristics` (для
    системных плейсхолдеров `batch_number`/`sample_id`/`thickness`).
  - `protocol_test.go` — переписан под rich-node рендер (~15 тестов: резолв
    плейсхолдеров, HTML/DOCX рендер узлов, легаси-фолбэк, `series_no` колонка).
  - `main.go` — роут `GET .../short-view` удалён. `lims_refs.go` — текст ошибки
    валидации presentation "sections" → "blocks".
  - `go build`/`go vet`/`go test` — чисто. Деплой — заливка `main.go`,
    `lims_refs.go`, `results.go`, `protocol.go`, `protocol_test.go` (pscp) +
    `docker compose up -d --build lab` на VDS, health `{"status":"ok"}` (2026-08-23,
    в тот же день, что и код — предыдущая секционная версия НЕ была задеплоена
    вообще, минуя промежуточный релиз).

- **2026-08-22 — секции представления (заменили плоский `presentation.fields`),
  3 вида вывода (ui/excerpt/protocol), короткий вид (JSON), форма испытателя
  (`operator_form`). НЕ ЗАДЕПЛОЕНО на момент записи — локально build/vet/test
  чисто, деплой отдельным подтверждённым шагом.**
  - Жалоба пользователя: "все атрибуты формируют одну длинную сводную таблицу" —
    эталон структуры (присланные пользователем десктопные отчёты `30244.html`/
    `30402.html`) — пронумерованные тематические подразделы, каждый со своей
    мини-таблицей/графиком/выводом.
  - `results.go`: `PresentationField` — новое поле `Role` ("table"|"summary") и
    третий флаг `ShowInExcerpt` (было `ShowInUI`/`ShowInProtocol`); новые
    `PresentationChartRef`, `PresentationSection` (`ID`/`Title`/`Fields`/`Charts`);
    `MethodPresentation.Sections` заменяет `.Fields`. Новые `OperatorFormField`/
    `MethodOperatorForm` + поле `MethodConfig.OperatorForm`.
  - **`parseMethodPresentation(raw []byte) MethodPresentation`** — единая точка
    разбора JSONB `presentation`, с легаси-фолбэком: старая плоская форма
    (`{"fields":[...]}`, до этой правки) оборачивается в одну секцию "Показатели"
    на лету, без SQL-миграции данных. Критично: ДО этой правки сырой JSON
    `presentation` парсили **три независимых места** (`loadMethodConfig` в
    results.go, `handleListMethods` через `unmarshalPresentation` в references.go,
    `sync.go`'s pull-хендлер) — если поправить только одно, остальные продолжили
    бы отдавать старую форму. Все три теперь вызывают `parseMethodPresentation`.
  - `protocol.go`: `filterSectionsForTemplate`-аналог — `buildProtocolSections`
    (использует `showInKind`/`buildSectionFields`) строит секции для запрошенного
    вида; для `template=protocol` несконфигурированные ключи серий/статистики
    добираются алфавитным хвостом "Прочие показатели" (сохраняет старую гарантию
    "протокол не теряет данные молча"); `ui`/`excerpt` показывают только явно
    сконфигурированное (по решению пользователя — "пользователь должен
    определять, что включить в выписку"). `protocolHTML`/`protocolDocx`
    переписаны на рендер по секциям (заголовок + мини-таблица + резюме-список +
    график секции) вместо одной сводной таблицы + отдельных блоков stats/aggregated.
  - `handleProtocol` читает `?template=ui|excerpt|protocol` (по умолчанию
    `protocol` — совместимость со старыми клиентами).
  - Новый `handleShortView`/`buildShortView` (`GET .../short-view`) — та же
    группировка, что и `template=ui`, но отдаёт структурированный JSON
    (`shortViewSection`/`shortViewTable`/`shortViewColumn`), не HTML — общая точка
    для карточки результатов sbe-lims и нового read-only блока в sbe-requests
    (раньше sbe-requests вообще не показывал результаты метода).
  - `main.go`: миграция `ALTER TABLE methods ADD COLUMN IF NOT EXISTS
    operator_form JSONB NOT NULL DEFAULT '{}'`; новый роут `GET
    /api/lab/requests/{id}/short-view` (`requirePerm("viewer")` + `requireLabRead`
    внутри хендлера, тот же паттерн, что `/results`/`/chart`).
  - `lims_refs.go`: `handleUpdateMethodConfig` — новое поле `OperatorForm
    *json.RawMessage` в PATCH-запросе, валидация JSON-объекта, COALESCE-параметр
    в SQL (тот же паттерн, что `Presentation`).
  - `protocol_test.go` — переписан под секции: `TestBuildSectionFieldsRespectsOrder`/
    `SkipsFieldWithoutData`/`SummaryRole`/`PerKindVisibility`,
    `TestBuildProtocolSectionsFallbackAlphabetical`/`NoFallbackForUIOrExcerpt`/
    `DropsEmptySection`, `TestParseMethodPresentationLegacyFallback`/`NewShape`/`Empty`
    (не удалялись старые тесты, переписаны 1:1 под новые функции — см. память
    keep-test-and-check-scripts).
  - `go build`/`go vet`/`go test ./...` — чисто.

- **2026-08-22 — правила классификации переписаны в третий раз за сессию:
  неявная левая часть сравнения + динамическая таблица subjects; ЗАДЕПЛОЕНО.
  ⚠️ Пользователь явно подтвердил: сейчас проверяется УДОБСТВО/ЛОГИКА UI, а
  НЕ реальное функционирование расчётов/классификации — то проверят отдельно,
  после того как эргономика будет закончена. Не удивляться дальнейшим правкам
  этой модели.**
  - `applyClassification` → `applyRuleToSubjects`: правило теперь = ОДНА схема
    условий (`branches`), применяемая ПО ОТДЕЛЬНОСТИ к каждой строке
    `subjects` (`input_attribute_id` → `output_attribute_id`) — значение
    input-атрибута подставляется как НЕЯВНАЯ левая часть во все `clauses`,
    сама схема условий конкретных атрибутов не упоминает. Заменяет версию с
    `output_name`/один атрибут-источник на всё правило (см. запись 2026-08-22
    ниже про branches/clauses) — та по факту не позволяла оценивать несколько
    атрибутов одной и той же логикой, чего пользователю и было нужно.
  - Убрана агрегация по сериям ЦЕЛИКОМ (по прямой правке пользователя — «всегда
    не сравнивать»): `classifyCtx.seriesValues`/`agg` и мёртвый код
    (`aggregateNumeric`, `collectParamValues`) удалены. `applyClassification`
    больше не принимает `seriesValues` — вызовы из `saveResultSeries`/
    `handleCalculateSeries` обновлены.
  - `evalClause`/`evalBranch`/`evaluateBranches` принимают `subjectValue`
    явным параметром вместо чтения `clause["left"]`.
  - `results_test.go` переписан (13 тестов; новый `TestApplyRuleToSubjectsMultiple`
    — ключевой сценарий: разные subjects с разными значениями input-атрибута
    получают разные grade в СВОИХ output-атрибутах). `go build`/`go vet`/
    `go test`/`gofmt -l` — чисто. **Задеплоено на VDS**, health OK.

- **2026-08-22 — email-импорт: разрешение названия продукта по ЕКН вместо
  заглушки "Без названия"; разовый backfill; ЗАДЕПЛОЕНО, backfill выполнен.**
  - Баг, найденный пользователем на реальной импортированной заявке: ЕКН указан
    и валиден, но название продукта — "Без названия" навсегда, потому что
    `applyRequestEmail` (`email_ingest.go`) при отсутствии `product_name` в
    письме ставила заглушку и НИКОГДА не обращалась к справочнику ЕКН
    (ekn-service), даже когда сам номер был в справочнике.
  - **`ekn_client.go` (новый файл)**: `lookupEknProductName(ctx, ekn)` — GET
    `http://ekn:3000/api/ekn/product/{ekn}` (тот же docker-network `internal`,
    без изменений docker-compose.yml). Авторизация — служебный JWT, подписанный
    тем же `JWT_SECRET` (общий для всех сервисов стека, см. `jwt.go
    mintServiceJWT`), с `app_id="ekn"` и email существующего владельца
    приложения `ekn` (`polishchuk@tn.ru`, admin в `ekn_permissions`) — по
    согласованию с пользователем НЕ заводили отдельную служебную запись, чтобы
    не трогать БД ekn лишний раз. Отказоустойчиво: пустой результат при любой
    ошибке/недоступности ekn-service, заявка всё равно создаётся (с заглушкой).
  - `email_ingest.go`: перед заглушкой `missingNamePlaceholder` ("Без названия")
    теперь пробует `lookupEknProductName`, если `ekn` задан, а `product_name`
    из письма — нет. Работает для ПИСЕМ, ПОСТУПАЮЩИХ С ЭТОГО МОМЕНТА.
  - **Разовый backfill уже импортированных заявок**: `POST
    /api/lab/admin/backfill-ekn-names` (admin) — сканирует `objects` с именем
    `''`/`missingNamePlaceholder` и непустым `characteristics.ekn`, резолвит по
    тому же `lookupEknProductName`, обновляет `objects.name` и `requests.title`
    (только там, где title тоже был заглушкой). Идемпотентна (повторный вызов
    не находит уже исправленные строки), НЕ вызывается автоматически при
    старте (не хотим сетевых вызовов к ekn-service в цепочке запуска — `lab`
    не зависит от `ekn` в docker-compose). **Выполнен вручную сразу после
    деплоя**: `{"checked":1,"fixed":1}` — единственная затронутая заявка
    проверена в БД, `objects.name`/`requests.title` теперь корректны, заглушек
    среди ЕКН-заявок не осталось.
  - Смежный фронтенд-баг в `sbe-requests` (локальный кэш объектов не обновлялся
    после `createObject()`, из-за чего сохранение заявки визуально "стирало"
    только что введённые ЕКН/номер партии/название) — исправлен там же, см.
    `sbe-requests/AGENTS.md` (2026-08-22).
  - `go build`/`go vet`/`go test`/`gofmt -l` — чисто. **Задеплоено на VDS**
    (`docker compose up -d --build lab`), health OK.

- **2026-08-22 — правила классификации переработаны в модель branches/clauses;
  запрет терминов «лучше»/«хуже»; закрыт скрытый PATCH-баг; ЗАДЕПЛОЕНО на VDS.**
  - `results.go`: `applyClassification` переписан с единого `conditions[]` (один
    фиксированный атрибут-источник на правило) на составную модель —
    `ClassificationRule{output_name, aggregation_rule, branches[]}`,
    `ClassificationBranch{clauses?, join?, grade}`, `ClassificationClause{left:
    Operand, operator, right: Operand}` (оба операнда — атрибут/литерал/целевой
    показатель, симметрично). Причина: предыдущая единая модель по факту
    сводила пороговое/булево/соответствие к одному шаблону, но пользователь
    указал на реальную потребность — составные условия с И/ИЛИ, как в Excel
    `IF`/`AND`/`OR`, со словом «Если» явно видимым в форме клиента (не только в
    подписи-подсказке). Новые функции: `evaluateBranches`/`evalBranch`/
    `evalClause`/`classifyCtx.resolveOperand`/`resolveAttributeValue`.
  - **Явное указание пользователя: термины «лучше»/«хуже» (best/worst,
    лучший/худший) больше НЕ используются нигде в проекте** — оценочные категории
    неприменимы к объективной оценке результатов испытаний. Заменено: DSL
    `worst_grade`/`best_grade` → `min_grade`/`max_grade` (`dsl.go`); правило
    классификации `aggregation_rule`: `best`/`worst` → `min`/`max`, плюс новое
    явное значение **`none`** (по умолчанию) — НЕ сравнивать между сериями, брать
    значение текущей записи (одной серии/агрегата) как есть, без свода по
    сериям; `avg`/`min`/`max` — сводить числовые значения атрибута по всем сериям.
  - **Попутно найден и исправлен скрытый баг** `handleUpdateMethodConfig`
    (`lims_refs.go`): PATCH безусловно перезатирал `formulas`/`classification`/
    `chart_configs`/`input_parameters`/`presentation` до `"[]"`/`"{}"`, если поле
    не пришло в запросе (не COALESCE, в отличие от уже частичного `description`) —
    риск потери данных при любом действительно частичном PATCH. Теперь честный
    частичный PATCH для всех полей; добавлена поддержка `determinable_indicators`
    (позволяет клиенту редактировать порядок показателей после создания метода).
  - На машине разработки команда `go` резолвилась в несвязанный npm-пакет
    (`gocli/go`, легитимный, но не Go) — переустановлен реальный Go
    (`winget install --id GoLang.Go`, 1.26.7); из-за этого несколько прогонов
    `go build`/`go test` в начале дня были фиктивными (гонял npm-пакет, не Go) —
    после исправления все прогоны настоящие.
  - Тесты: `results_test.go` полностью переписан под branches/clauses (13
    тестов: порядок веток, И/ИЛИ, атрибут-к-атрибуту, ранговая инверсия,
    соответствие целевому показателю, пропущенный операнд); `dsl_test.go`
    переименован `TestDSLWorstBestGrade` → `TestDSLMinMaxGrade`.
    `go build`/`go vet`/`go test`/`gofmt -l` — все чистые.
  - **Задеплоено на VDS** (`docker compose up -d --build lab`, несколько раз по
    ходу правок; последний — с моделью branches/clauses и терминологией),
    health `{"status":"ok"}`. Заодно выяснилось, что весь конфигуратор методов
    (запись 2026-08-21 ниже) фактически НИКОГДА не деплоился до этого дня — этим
    объяснялось «атрибуты/правила не сохраняются» при тестировании клиентом:
    старый живой сервер вообще не отдавал `input_parameters`/`classification` в
    `GET`/`sync/pull`.

- **2026-08-21 — конфигуратор методов: атрибуты/формулы/классификация/представление
  (блоки 1-3 из запроса пользователя); ИИ-черновик из стандарта; синонимы для
  email-импорта. НЕ ЗАДЕПЛОЕНО — код готов и протестирован локально (`go build`/
  `go test` зелёные), деплой на VDS ждёт отдельного подтверждения пользователя.**
  - **Блокирующий баг (исправлен первым)**: `GET /methods` и `GET /sync/pull`
    (`references.go`/`sync.go`) вообще не выбирали `formulas`/`classification`/
    `chart_configs`/`input_parameters` — конфигуратор в клиенте всегда открывался
    пустым, `PATCH` безусловно перезатирал реальные данные до `"[]"`. `Method`
    struct дополнена всеми 4 полями + новым `presentation`.
  - **`input_parameters` → структурированные атрибуты метода** (`MethodAttribute`:
    id/name/data_type/fill_method/level/formula?/aggregation?/synonyms?, см. ниже) —
    переиспользована существующая пустая JSONB-колонка, без миграции схемы.
    `deriveFormulasFromAttributes` (`lims_refs.go`) при каждом `PATCH` с
    `input_parameters` **перестраивает `formulas[]` целиком** из атрибутов —
    расчётные атрибуты передают формулу как есть, агрегированные без своей формулы
    получают автоформулу `{avg|min|max}(source)` (тот же исполнитель, что уже
    работал для агрегированных формул).
  - **DSL (`dsl.go`) — точечные built-in**, не общий скриптинг (согласовано с
    пользователем): многоаргументные `avg(a,b,c)`/`min`/`max`/`sum` (среднее
    нескольких атрибутов ОДНОЙ серии, не по сериям); `worst_grade`/`best_grade`
    (сравнение по порядку `determinable_indicators` метода); `interpolate(x, xs,
    ys)` (линейная интерполяция по атрибутам-массивам, калибровочные таблицы);
    `agg_where(fn, value_attr, cond_attr, value)` (условная агрегация по сериям).
  - **Классификация — новый `rule_type: "compliance"`** (`results.go`): цель —
    `objects.characteristics.target_indicators[methodId]` заявки (уже реализовано
    в sbe-requests, не нужна отдельная таблица целевых классов продукта, как в
    legacy); сравнение по индексу в `determinable_indicators`. Существующий
    `threshold`-классификатор проверен — уже сортирует пороги по `value` ↑ и берёт
    первый подходящий (соответствует confirmed-семантике из
    `LIMS_LPI/service/classification_service.py`), фикс не потребовался.
  - **`presentation` (новая JSONB-колонка, блок 3)** — порядок/подписи/видимость
    столбцов таблицы результатов (UI) и протокола: `{fields: [{attribute_id, label?,
    show_in_ui, show_in_protocol}]}`. **Найден и исправлен попутно баг**:
    `protocol.go` строил список колонок через `keys := map[string]bool{}` — обход
    `map` в Go недетерминирован, порядок столбцов протокола был случайным от
    рендера к рендеру. `orderedColumns` теперь берёт порядок из `presentation.fields`
    (отфильтрованных по `show_in_protocol`), остальные найденные ключи — алфавитным
    хвостом (детерминированный фолбэк для методов без presentation — фикс
    недетерминированности касается ВСЕХ методов, не только сконфигурированных).
    Фото-атрибуты (`data_type=photo`) — `<img>` превью в HTML-протоколе; в DOCX —
    текст/ссылка (свой DOCX-writer не умеет медиа-части/relationships, встраивание
    изображений — отдельная, более крупная задача, осознанно не в этой фазе).
  - **Синонимы атрибута** (`MethodAttribute.Synonyms []string`) — конфигуратор может
    назвать атрибут как удобно (например по смыслу из текста стандарта), не
    оглядываясь на то, как поле называется в legacy email-письмах десктопной ЛИМС.
    `resolveResultKey` (`email_ingest.go`, вынесена в чистую функцию с тестами) —
    приоритет: synonyms конкретного атрибута метода (настроены пользователем) >
    глобальный `canonicalFieldNames` > `knownRawFields` (оставлен как есть) >
    неизвестное (лог). Найдено на практике: ИИ-черновик атрибутов из ГОСТ 30402-96
    назвал длительность воспламенения `flame_duration`, а email-импорт уже ждёт
    `flam_time` (`canonicalFieldNames`/`knownRawFields`, метод-специфичных карт там
    нет) — без synonyms результаты из писем не попадали бы в нужный атрибут.
  - Тесты: `dsl_test.go` (built-in функции, включая реальный пример ГГ `ap00022`:
    `avg_comb_length=100.0`, `delta_by_mass≈20.077`), `results_test.go`
    (threshold-сортировка, compliance), `protocol_test.go` (детерминированный
    порядок колонок + фолбэк), `lims_refs_test.go` (`deriveFormulasFromAttributes`),
    `email_ingest_test.go` (`resolveResultKey`, приоритет synonyms).
  - `go build ./...`/`go vet ./...`/`go test ./...` — все зелёные. **Деплоя на VDS не
    было** — ждёт явного подтверждения пользователя (см. пометку в заголовке записи).

- **2026-08-21 — перенос исторических заявок LPITrack в проект «Old»; дедуп объектов;
  режим CLI `import-lpitrack-history`; uppercase кода проекта.**
  - Новый файл `import_history.go` + ветка в `main.go` (`./mailers-lab
    import-lpitrack-history -file=<path.json> [-dry-run]`) — постоянный CLI-режим
    (сервер не поднимается), не одноразовый выброс-скрипт. Переносит исторические
    заявки из почтового трекера `LPITrack` (подготовка — `plugins/scripts/
    prepare_lpitrack_import.py`, сверяет `mail_records.jsonl` с desktop-базой
    `LIMS_LPI/config/lims.db`) с нумерацией по РЕАЛЬНОМУ году подачи, а не текущему
    году сервера — поэтому не через `POST /requests`/`sync/push` (оба всегда берут
    `time.Now().UTC().Year()`), а прямой вызов `nextSeq`/`buildNumbers`
    (`requests.go`) с историческим годом, по прецеденту `rollout.go` (явные
    `created_at`/`updated_at` в INSERT).
  - **Багфикс, найден на собственном `-dry-run`**: `nextSeq` пишет в `request_seq`
    через `s.pool` напрямую, не через переданную транзакцию — откат транзакции при
    `-dry-run` НЕ отменял продвижение счётчика (реальный побочный эффект без единой
    вставленной строки заявки). Добавлен `nextSeqTx(ctx, tx, year)` — тот же SQL,
    но через `tx`, используется вместо `nextSeq` в `importOneLpitrackRequest`.
    Испорченные счётчики (`request_seq` 2025/2026) сброшены (`DELETE`, безопасно —
    `requests` была пуста).
  - Перенесено **469 заявок** (сверка почты (546 уникальных `external_id`) с
    desktop-базой (565 заявок, метод/статус уже разрешён там) — 449 есть в обоих
    источниках, 20 только в почте с известным методом; 77 только в почте без метода
    вовсе и 116 только в desktop без надёжной даты подачи (там `created_at` —
    дата внутреннего бэкфилла desktop-приложения, не реальная дата) — пропущены по
    решению пользователя, не гадать). Все — в проект `OLD` (`code=OLD`, уже создан
    пользователем), `status='completed'` (жёстко, по решению пользователя),
    `external_id` = число из письма без префикса `LPIZAYAVKINAPRO-` — благодаря
    этому `applyApplicationEmail` (`email_ingest.go:329-334`, проверка
    `SELECT id FROM requests WHERE external_id=$1`) автоматически не создаст дублей
    для этих заявок, когда включат живой приём почты — отдельного шага
    «пометить письма как обработанные» не нужно. `pg_dump`-бэкап перед запуском.
  - **Дедуп справочника `objects`**: 469 → 134 (335 удалено, столько же заявок
    `requests.object_id` перепривязано на канон). Группировка строго по
    `trim(name)` (регистр важен — по решению пользователя, включая объекты
    «без названия», которые тоже объединены — 129 заявок теперь у одного объекта).
    Канон группы — `MIN(id)` (самая ранняя запись; импорт шёл в хронологическом
    порядке, поэтому `id` коррелирует с реальной датой). Проверено: единственная
    FK на `objects` — `requests.object_id` (`pg_constraint` запрос), после дедупа
    0 висящих ссылок. `pg_dump`-бэкап перед запуском. Компенсирующая фича в UI —
    кнопка «→ Заявки» в справочнике объектов обоих плагинов (см. `sbe-requests/
    AGENTS.md`, `sbe-lims/AGENTS.md`, v0.1.12 у обоих).
  - `projects.go`: `handleCreateProject`/`handleUpdateProject` — код проекта теперь
    всегда приводится к верхнему регистру (`strings.ToUpper(strings.TrimSpace(...))`)
    перед валидацией/записью. Не меняли в `ensureEknProject` (EKN-коды сравниваются
    без учёта регистра нигде специально — риск разъехаться с уже созданными
    EKN-проектами, если один вызов апперкейснет, а поиск по `code=$1` — нет).
  - Проверено: `go build ./...` OK, деплой на VDS (`docker compose up -d --build
    lab`), health OK, оба `-dry-run` (до и после багфикса) чисто откатились,
    реальный прогон подтверждён точечными запросами (количество/статус/годы/
    диапазон номеров, отсутствие дублей имён, 0 висящих `object_id`).

- **2026-08-19 — модель ролей: superadmin, lab_auditor, видимость `/labs` (реализовано,
  задеплоено, E2E).** По плану наполнения sbe-lims (роли, ранее только спроектированы
  в sbe-lims/AGENTS.md «Запланировано»). Объём **ограничен намеренно** — делегированные
  полномочия `lab_admin` внутри своей лабы (без app-level admin: добавление участников,
  правка методов своей лабы) **не реализованы** — это отдельная задача авторизации
  по ресурсу, не просто сравнение рангов; `lab_admin` сегодня по факту равен
  `lab_operator` с точки зрения сервера (только запись результатов, не более).
  - `jwt.go`: `roleRank` — `superadmin`(4) выше `admin`(3).
  - `permissions.go`: `handleSetPermission` принимает `superadmin`; назначать/снимать
    `superadmin` может только действующий `superadmin` (иначе admin мог бы повысить
    себя через тот же admin-only роут — явная защита от самоповышения).
  - `register.go`: `seedOwner` теперь `DO UPDATE` (не `DO NOTHING`) — `LAB_OWNER_EMAIL`
    всегда становится/остаётся `superadmin` при каждом старте сервиса.
  - `references.go`: `handleListLabs` — admin/superadmin видят все лабы; остальные —
    только те, где есть строка в `lab_members` (`WHERE id IN (SELECT lab_id FROM
    lab_members WHERE email = $1)`).
  - `main.go`: `POST /labs` — `admin` → `superadmin` (создание лабораторий теперь
    только у superadmin, по дизайн-таблице ролей; ранее мог любой admin).
  - `lims_refs.go`: `lab_members.role` принимает новую `lab_auditor`; новая
    `requireLabRead` (=`requireLabAccess` + `lab_auditor`) — для ЧТЕНИЯ (результаты/
    графики/протокол); `requireLabAccess` остаётся write-only (lab_operator/lab_admin/
    app-admin+), auditor туда не допускается.
  - `results.go` (`handleListResults`), `charts.go` (`handleChart`), `protocol.go`
    (`handleProtocol`) переведены на `requireLabRead`; `handleCreateResult`/
    `handleCalculateSeries` (запись) — на прежнем `requireLabAccess`.
  - ⚠️ **Не исправлено, задокументировано как известный пробел**: `handleSetRequestStatus`
    (`POST /requests/{id}/status`) гейтится только `requestVisible` (видимость), а не
    write-правом — то есть теоретически смену статуса может вызвать любой, кому заявка
    просто *видна* (включая participant группы), а не только lab_operator/lab_admin/
    владелец. Не трогал: используется также sbe-requests для смены статуса владельцем
    заявки, и правильная семантика (кто именно должен мочь менять статус — только
    владелец? только сотрудник лабы? оба?) не была явно зафиксирована ни в одной спеке —
    менять сейчас означало бы гадать и рисковать регрессией в обоих потребителях.
  - **E2E** (тестовые `lab_members`/`lab_permissions` строки, удалены после): auditor
    видит только свою лабу в `GET /labs`, читает результаты (200), не может их писать
    (403); обычный admin не может создать лабу (403) и не может назначить себе/другому
    superadmin (403); superadmin создаёт лабу (200); владелец подтверждён как
    `superadmin` в БД после деплоя.

- **2026-08-19 — E2E ЛИМС-расширения (графики/протокол/дашборд ОК; найден пробел
  в aggregated_results).** Проверено вживую через curl с реальным JWT (не только по БД,
  как раньше) на существующей тест-заявке 12 (метод GG-M1, chart_config `c1`, formulas
  с `mass_loss`/`comb_grade`): `GET .../chart/c1` → 200, `image/png`, 2453 байт;
  `POST .../protocol` → 200, корректный HTML (шапка + таблица серий + статистика) и
  валидный `docx_base64` (PK-сигнатура zip); `GET /dashboard?period=month` → 200,
  агрегаты по статусу/методу совпадают с БД (total 12). **Найден пробел**:
  `GET .../results/aggregated` всегда возвращает `[]` — не потому что не протестировано,
  а потому что **ничего не пишет в `aggregated_results`** (таблица только читается —
  `results.go:550`, `protocol.go:123` — и мигрируется в `rollout.go`, INSERT нигде нет).
  Причина глубже: `applyFormulas` (`results.go`) применяет ВСЕ формулы метода одинаково,
  к текущей серии, **игнорируя `apply_level`** — формула с `apply_level: "aggregated"`
  (пример: `comb_grade` метода GG-M1, `if avg(comb_length) > 150 then 'A' else 'B'`,
  задумана как одна оценка на заявку) на практике считается для каждой серии отдельно
  и пишется в `values` серии, а не в `aggregated_results`. `protocol.go`'s
  `loadAggregatedRow` вызывается с проигнорированной ошибкой (`agg, _ :=`) — деградирует
  тихо, протокол просто не показывает агрегатный блок, не падает.
  **Исправлено и задеплоено в этой же сессии**: `applyFormulas` теперь пропускает
  формулы с `apply_level == "aggregated"`; новая `applyAggregatedFormulas(ctx, requestID,
  methodID)` считает их по всем сериям заявки+метода (`buildFormulaEnv` с пустым
  «текущим» — только `SeriesParams`) и пишет результат в `aggregated_results`
  (delete+insert по `calculation_type='formula_aggregated'`, та же схема, что
  `recomputeStatistics` использует для стат-строки). Вызывается из `handleCreateResult`
  и `handleCalculateSeries` рядом с `recomputeStatistics`. Задеплоено на VDS
  (`docker compose up -d --build lab`). **E2E повторно подтверждён** на заявке 12:
  `comb_grade` больше не попадает в `values` серии (проверено `GET /results`), зато
  появляется в `GET /results/aggregated` (`{"comb_grade":"B"}`,
  `calculation_type: "formula_aggregated"`) и в HTML протокола (`POST /protocol`).
  Стартовая заявка 12/серия 1 очищена от старого некорректного `comb_grade` в `values`
  (`UPDATE measurement_results SET values = values - 'comb_grade' ...`) перед повторным
  пересчётом — остальные тестовые данные (1-15) не трогались.

- **2026-08-19 — видимость заявок по lab-скоупу (пробел найден, исправлено, задеплоено, E2E).**
  При проверке документации перед наполнением sbe-lims найден пробел: specification.md
  утверждал, что сотрудник лаборатории видит заявки своих методов (по `lab_members`),
  но `visibleRequestsQuery`/`loadVisibleRequests` и `requestVisible` (`requests.go`)
  реально фильтровали только по owner/группе/admin — без единого упоминания
  `lab_members`. `requireLabAccess` (`lims_refs.go`) проверяет lab-скоуп, но только на
  уровне результатов/графиков/протокола конкретной заявки — не на уровне списка/детали
  заявки, т.е. сотрудник лаборатории, не будучи владельцем/участником группы, не мог
  увидеть заявку своего метода вовсе (при том что мог бы работать с её результатами,
  если бы узнал id откуда-то ещё). **Правки**: `requestVisible` и `visibleRequestsQuery`
  (обе — не-admin ветка) дополнены условием `method_id IN (SELECT m.id FROM methods m
  JOIN lab_members lm ON lm.lab_id = m.lab_id WHERE lm.email = $1)` (OR к существующим
  owner/группа). Дашборд (`dashboard.go`) не трогали — он агрегирует по всем заявкам без
  фильтра по пользователю, это отдельное, ранее принятое поведение. Локальной Go-сборки
  нет — компиляция проверяется сборкой в Docker при деплое.
  **Задеплоено на VDS** (`docker compose up -d --build lab`, health `{"status":"ok"}`).
  **E2E пройден**: тестовый `lab_members(lab_id=1, role=lab_operator)` без владения/группы
  → видит 12 заявок лаборатории 1 в `GET /requests` (200) и конкретную заявку в
  `GET /requests/{id}` (200); пользователь без какой-либо связи с заявками → `GET /requests`
  возвращает 0, `GET /requests/{id}` → 403 (видимость по умолчанию не потекла). Тестовые
  данные удалены (`DELETE FROM lab_members WHERE email = 'e2e-labop@test.local'`).

- **2026-08-19 — `external_id` для заявок переходного периода миграции (реализовано, задеплоено).**
  По решению пользователя: перед переносом заявок из десктопной ЛИМС (`LIMS_LPI`, см. её
  AGENTS.md для контекста ревью) заведена сущность `requests.external_id` (TEXT, default '',
  индекс по непустым) — хранит номер из legacy email-трекера (`LPITrack`, вид
  `"LPIZAYAVKINAPRO-<N>"`, простая сквозная последовательность без года/проекта/лаборатории —
  несовместима с форматом `{projectID}-{NNN}/{yyyy}-{labID}-{methodID}`). У новых заявок,
  созданных в этой системе, поле остаётся пустым; заполняется только при импорте legacy-заявок.
  Проведена живая индексация почты `lpitn@yandex.ru` (IMAP, read-only, `Message-ID`-safe) —
  подтверждено: одно email-заявка из трекера = один метод (`ID: "LPIZAYAVKINAPRO-727"` и т.п.),
  что ложится на текущую модель «1 заявка = 1 метод» без конфликта.
  **Правки**: `main.go` (миграция `ALTER TABLE requests ADD COLUMN external_id` + индекс);
  `requests.go` (`Request.ExternalID`, `loadRequest`/`visibleRequestsQuery`/`loadVisibleRequests`
  читают поле; `handleCreateRequest`/`handleUpdateRequest` принимают и пишут); `sync.go`
  (`PushRequest.ExternalID`, `pushCreate`/`pushUpdate` читают и пишут). Локальной Go-сборки
  для проверки нет (тулчейн не установлен на машине) — компиляция проверяется сборкой в
  Docker на сервере при деплое (как всегда для этого сервиса). **Задеплоено на VDS
  2026-08-19**: `docker compose up -d --build lab`, health `{"status":"ok"}`, колонка
  `external_id` проверена (`text`, default `''::text`).

- **2026-08-19 — видимость проектов по группе (реализовано, задеплоено, E2E).**
  Дизайн/план: `docs/superpowers/specs/2026-08-19-sbe-requests-project-group-visibility-design.md`
  + `docs/superpowers/plans/2026-08-19-sbe-requests-project-group-visibility-plan.md`.
  `projects.group_id BIGINT REFERENCES groups(id)` (миграция). `Project.GroupID`.
  `handleCreateProject`/`handleUpdateProject` принимают `group_id` (0 → NULL через
  `nullableID`; валидация существования группы → 400 `group not found`).
  Новый `loadVisibleProjects(ctx, email)`: видимость = публичный (`group_id IS NULL`) ∨
  владелец ∨ admin (effectiveRole) ∨ член группы (`group_members`); **цепочка предков**
  видимых проектов добавляется рекурсивно (дерево не рвётся). Применён в
  `handleListProjects` и `handlePull`. Правки на операциях не менялись (create editor,
  update владелец/admin).
  Залито на сервер в `lab-service/` (main.go, projects.go, sync.go, md5 = локальным),
  контейнер `lab` пересобран и пересоздан. **E2E пройден**: viewer (член группы 1) видит
  проект группы 1 + публичные, не видит группу 2; stray без роли — только публичные;
  admin — все; цепочка предков (видимый подпроект группы 1 тянет скрытого родителя группы 2);
  PATCH group_id (привязать/отвязать) меняет видимость; pull фильтрует так же; 400 на
  несуществующую группу. E2E-данные удалены (проекты GRP-*, пользователь testgrp).
  ⚠️ Первая сборка упала на отсутствующем `context` в projects.go (класс багов groups.go
  2026-08-18) — добавлен импорт, сборка зелёная.

- **2026-08-18 — добавление методов к заявке: под-заявка с тем же NNN (реализовано, E2E).**
  `PushRequest` += `parent_id`. В `handlePush` новый `resolveSeq`: если `parent_id` указан,
  `reuseParentNumber` возвращает (number_seq, number_year) родителя — **только** для
  владельца/admin и **только** при статусе родителя `new`; иначе (нет/не владелец/не new) —
  выделяется новый NNN (заявка не теряется). Задеплоено (sync.go md5 `17051df5...`),
  контейнер `lab` пересобран.
  **Фикс сканирования**: `loadRequest`/`visibleRequestsQuery` падали на `NULL object_id`
  (`can't scan NULL into *int64`) — заявка с `object_id IS NULL` создавалась, но ответ
  push был `created:[]` (loadRequest падал после коммита). Добавлен
  `COALESCE(object_id, 0)` в три SELECT (requests.go).
  **E2E пройден**: push c `parent_id`=2 (NNN 2/2026, status new) → создана заявка с тем же
  `2/2026` и новым методом, в ответе `created[].request` с номерами; негатив — parent
  в `processing` → новый NNN; E2E-строки удалены.

- **2026-08-18 — ДИЗАЙН: декомпозиция заявки на под-заявки по методам (реализовано и задеплоено).**
  Дизайн: `docs/superpowers/specs/2026-08-18-sbe-requests-per-method-design.md`.
  1 заявка = 1 метод: в `requests` добавлены `method_id`/`customer_number`/`lab_number`,
  `request_methods` упраздняется (таблица остаётся пустой для совместимости, данные
  перенесены); группа с общим NNN — только через одинаковые `number_seq`+`number_year`
  (без шапки); `POST /requests` и `pushCreate` — один запрос → N под-заявок с общим NNN;
  `pushCreate` группирует новые заявки по `group_key` (сервер выделяет один NNN на группу,
  отвечает `created[]` с каждым client_id); `pushUpdate` больше не синхронизирует методы
  (метод фиксируется при создании); потребители `request_methods` (`charts.go`,
  `dashboard.go`, `lims_refs.go`, `protocol.go`) переведены на `requests.method_id`.
  **Раскатка данных** — `rollout.go`, запускается при старте после миграций (идемпотентно,
  детект по наличию строк в `request_methods`): одно-методные заявки получают
  метод/номера в свою строку (`UPDATE` без смены id); мульти-методные разбиваются на N
  под-заявок (`INSERT` с копией полей + одинаковые number_seq/number_year), файлы
  копируются во все под-заявки, `measurement_results`/`aggregated_results` переносятся по
  `(request_id, method_id)`, исходная заявка удаляется (каскад). `request_seq` не трогается.
  **Задеплоено на VDS 2026-08-18**: залиты `requests.go`/`sync.go`/`rollout.go`/`charts.go`/
  `dashboard.go`/`lims_refs.go`/`protocol.go`/`main.go`, контейнер `lab` пересобран
  (`docker compose up -d --build lab`), образ собрался с первого раза (Go-компиляция в Docker).
  **Rollout выполнен**: 10 legacy-заявок раскатаны («Заявка 1» → под-заявки 12/13, NNN=1;
  «проверка работы» → 14/15, NNN=7), `request_methods` пуст.
  **E2E пройден (нет JWT — токен сгенерирован из `.env` через openssl)**: push группы
  из 2 под-заявок (`group_key`) → созданы id 16/17 с общим NNN=14 (`14/2026-GG-M1`/
  `14/2026-GG-M2`), номера правильные; независимая смена статуса (16→processing, 17→new);
  ЛИМС-результат сохранён только на своей под-заявке 17. E2E-данные удалены из БД.
  ⚠️ **Плагин sbe-requests обновлён** (типы/БД-миграция кэша/push с `method_id`+`group_key`/
  view: таблица под-заявок отдельными строками, метод в карточке фиксирован); tsc/build OK.
  **Номер заявки больше не привязан к стеку методов — следующий NNN после rollout = 15.**

- **2026-08-18 — ЛИМС: результаты/DSL/графики/протокол/дашборд (план 2026-08-18-sbe-lims-plan.md).**
  Добавлены файлы: `dsl.go` (безопасный DSL-интерпретатор формул + классификация),
  `results.go` (CRUD серий результатов + авто-статистика + расчёт), `lims_refs.go`
  (справочники испытателей/оборудования/сотрудников лабораторий), `charts.go` (PNG по
  `methods.chart_configs`), `protocol.go` (HTML+docx), `dashboard.go` (агрегации).
  `main.go`: миграции новых таблиц (`inventors`, `inventor_methods`, `equipment`,
  `method_equipment`, `lab_members`, `measurement_results`, `aggregated_results`,
  `methods.formulas/classification/chart_configs/input_parameters`) + **все роуты переведены
  на префикс `/api/lab/*` внутри сервиса** + ЛИМС-endpoints. Статусы заявки расширены
  (received). `requests.go`/`sync.go` обновлены (поле status + received).
  **Задеплоено на VDS** (все файлы залиты, md5 совпадают с локальными), образ `mailers-lab`
  собран, контейнер пересоздан, `registerApp: lab registered`.
  **E2E частичный** (подтверждено по БД): создана серия измерений (request 1) + авто-статистика
  (`is_statistical_row=t`, `auto_statistics`), испытатели (2), оборудование (1), lab_members (1),
  статус заявки `processing`. `aggregated_results` пуст — **агрегаты/графики/протокол/дашборд
  полным E2E не покрыты** (требуется проверка с JWT).
  ⚠️ **Схема внутренних путей изменилась**: раньше `/health`/`/requests` (без префикса),
  теперь `/api/lab/*` — старая команда проверки (`wget localhost:3000/health`) даёт 404.

- **2026-08-18 — адаптация формы заявки под практику (план 2026-08-18-sbe-requests-form-adaptation-plan.md).**
  Миграции: `labs.type` (internal/external), `methods.determinable_indicators` (JSONB),
  `requests.priority`/`test_purpose`/`external_lab_id`/`ekn`. `requests.go`: новые поля в
  create/update/load/pull/push + **автопроект-ЕКН** (`ensureEknProject`): при `ekn` без проекта
  создаётся/переиспользуется проект с `code=ekn` (is_ekn=true). `references.go`:
  `Lab.type`, `Method.determinable_indicators` (list/create). sync.go: pull/push с новыми
  полями + автопроект в `pushCreate`. Фикс: после создания автопроекта в tx `loadProjectInfo`
  через пул не видел незакоммиченный проект (500) → `pi.code = ekn` напрямую.
  Залит на сервер в `lab-service/`, контейнер `lab` пересобран. **E2E пройден**:
  внешняя лаба (type=external), метод с показателями, объект с ЕКН (batch_number/ekn_snapshot),
  автопроект 068863 (is_ekn=true) + переиспользование при повторной заявке, приоритет/цель/
  external_lab_id/ekn в заявке, экспериментальный образец без ЕКН, pull с новыми полями.

- **2026-08-18 — push create возвращает созданную заявку (фикс номера в плагине).**
  Баг: клиент пушил новую заявку с положительным локальным id (`Date.now()`), сервер
  трактовал `p.ID > 0` как UPDATE несуществующей → 0 строк, `pushCreate` не вызывался,
  номер не присваивался. Фикс: `PushRequest` += `client_id`; `pushCreate` возвращает
  полную созданную заявку (`*Request`); `handlePush` отвечает
  `{"inserted", "updated", "created": [{client_id, request}]}` (пустой массив при отсутствии
  созданий). Залит на сервер в `lab-service/sync.go` (md5 `184744af8c4220d4c287129b1ea8e16f`),
  контейнер `lab` пересобран и пересоздан (recreate OK, контейнер Running).

- **2026-08-18 — создание (Этап 1 плана 2026-08-17-sbe-requests-lab-service-plan.md).**
  Сервис создан зеркалом documents-service (jwt.go/register.go/permissions.go/s3.go скопированы
  с адаптацией: роли viewer/editor/admin, таблицы lab_*). Миграции всех таблиц спеки §2.
  Нумерация заявок по §9 аддендума спеки (request_seq, глобальный по году NNN,
  customer_number/lab_number в request_methods). docker-compose: `lab-db` + `lab`,
  Caddy `/api/lab/*` → `lab:3000` (до `/api/*`); `.env.example`: `LAB_*`.
  auth-service `seedApps` → seed приложения `lab`.
  E2E на сервере — не проведён (деплой не выполнялся).
- **2026-08-18 — уточнение нумерации:** `{NNN}/{yyyy}` — единая сквозная нумерация по году,
  **не зависит от проекта**. Убраны ширина/ведущие нули (`%04d`/`%06d` для ЕКН-проектов) —
  NNN теперь простое значение счётчика (1, 2, 3, ...); `projectInfo` сведён к `code`
  (`loadProjectInfo` не читает `is_ekn`). Спека §9, AGENTS.md и план обновлены.
- **2026-08-18 — деплой + E2E на сервере (Этап 1 завершён).**
  Залиты все файлы в `lab-service/` на сервере, compose (`lab-db`+`lab`, LAB_* в auth-service,
  `lab_pgdata`, caddy `/api/lab/*` перед `/api/documents/*`) и Caddyfile; `.env` дополнен LAB_*.
  Пересобран `auth-service` (seed приложения `lab` — старый seed.go без LAB был причиной 403
  `/apps/register`). E2E-чек-лист: health 200, 401 без JWT, permissions/me (admin),
  labs/methods/objects/projects/groups/members создание и листинг, заявки с номерами
  (`ЕКН-2026-001-1/2026-GG-GG-M1` для заказчика + `1/2026-GG-M1` для лаборатории, оба метода
  делят NNN), сквозная нумерация (1/2/3/5 — 4 «сгорел» при неудачном push, по дизайну),
  видимость (test2-viewer видит заявку 1 через группу, не видит 3; status/PATCH — 403),
  sync/pull (фильтр видимости, даты справочников заполнены), sync/push (update LWW + create),
  файлы S3 upload/download MATCH (sbe-doc через rclone), permissions + common-access
  (test3 без роли: 403 → после common-access viewer — viewer, без доступа к приватным заявкам).
  Найденные в E2E дефекты исправлены (см. ниже). Тестовые данные в БД (`GG`, методы, заявки 1–5,
  группа) и файл в S3 оставлены для разработки плагина (Этап 2).

### Исправления по итогам E2E (2026-08-18)

1. **`groups.go` не компилировался**: `context` не был импортирован (первая сборка в Docker упала).
   Добавлен `context` в импорты.
2. **Класс багов «0 вместо NULL» для FK-колонок** (нарушение `..._fkey` SQLSTATE 23503):
   `projects.parent_id`, `requests.project_id`/`group_id`/`object_id` передавались как `0`,
   а не `NULL` (строки с id=0 нет) — создание проекта/заявки и push падали. Исправлено:
   хелпер `nullableID(id)` (0 → NULL) применён в create project/request, push create/update;
   в `UPDATE requests`/`projects` вместо `COALESCE($N, col)` — `CASE WHEN $N = 0 THEN NULL ELSE COALESCE(...)`
   (0 = «отвязать»).
3. **NULL-scan**: `projects.parent_id` NULL не сканировался в `int64` (`can't scan NULL into *int64`)
   → list/pull проектов падал. Исправлено: `COALESCE(parent_id, 0)` в SELECT list и pull;
   аналогично `COALESCE(project_id, 0)`/`COALESCE(group_id, 0)` в loadRequest/visibleRequestsQuery.
4. **Маскировка ошибок в `handleCreateProject`**: любая ошибка (в т.ч. 23503) отвечала
   «code already exists». Теперь `pgx.ErrNoRows` → конфликт (409), прочие ошибки — `db error` + лог.
5. **pull labs/methods/objects**: не возвращались `created_at`/`updated_at` (SELECT их не тянул) —
   клиентский кэш не мог строить LWW. Добавлены даты во все три SELECT.

## Грабли Go-регулярок и разбора названий материала (2026-10-17)

Добыто при разработке разбора материала для аналогов (`material_key.go`). Все три
случая ломаются **молча** — программа работает, но регулярка ничего не находит.

1. **`(?i)` в Go ломает кириллицу — ставить его нельзя рядом с русским текстом.**
   Проверено голыми строками, без нашего кода:
   - `regexp.MustCompile("(?i)мм").FindString("2,0 ММ")` → **пусто** (должно найтись);
   - `regexp.MustCompile("мм").FindString("2,0 ММ")` → пусто (ожидаемо, регистр разный);
   - `regexp.MustCompile("(?i)mm").FindString("2,0 MM")` → находит.
   То есть флаг работает для латиницы и молча перестаёт работать для кириллицы.
   Лечение: писать кириллицу **только в нижнем регистре** (строку до сравнения
   приводит `strings.ToLower`), а `(?i)` применять лишь к латинской части шаблона
   (`…|\x{043C}\x{043C}|(?i)mm`).

2. **`\b` рядом с кириллицей ведёт себя непредсказуемо.** `\bмм\b` на `"2,0 мм"` не
   находит; `мм` без границ — находит. Границы слова рассчитаны на латиницу.
   Лечение: в шаблонах с кириллицей не использовать `\b`; границы строить через
   `\p{Cyrillic}` или проверять отдельно на Go (`containsWholeToken`).

3. **Наличие `"мм"` в строке зависит от соседних символов — это не баг Go, а моя
   ошибка чтения.** Строка `"2,0 мембрана"` содержит `"ме"`, а не `"мм"`: байты
   `D0 BC D0 B5`. Полчаса ушло на поиск «несуществующей ошибки регулярки»; вывод —
   **перед отладкой регулярки проверять байты входа** (`% X` на подстроке), а не
   верить глазам: «мм» и «мембрана» на экране похожи.

Побочное правило разбора толщины (решение пользователя 2026-10-17): толщина
определяется **по числу знаков после запятой**, а не по слову «мм», потому что в
живых названиях единицы часто нет (`Arctiс 2,0 мембрана`, `Logicroof V-RP 1,2`).
Один знак (`2,0` / `1,5` / `1,6`) — толщина в мм; два знака (`2,10`) — ширина в
метрах; целое число — толщиной не считается, кроме третьего числа тройного
габарита плиты (`L-2385х1185х40` → 40).

## Статистика ошибок и отступлений

- Локальной Go-сборки нет (на машине отсутствует тулчейн) — компиляция проверяется
  сборкой в Docker на сервере; первая сборка 2026-08-18 упала на отсутствующем `context`,
  после фикса сборка зелёная, сервис развёрнут.
- **⚠️ Как проверка этого сервиса даёт ложный «зелёный» (разбор 2026-10-29).** Правки
  делаются в вольте, а `go build`/`go vet`/`go test` гоняются в контейнере с
  примонтированным серверным каталогом — между ними обязателен `scp`. В партии по
  `email_ingest_pending_results` новый файл `pending_decision.go` на сервер не уехал,
  и прогоны честно проверяли старый код без изменений: тест в файле тестов был, а
  функции не существовало.
  - **Главная причина ложного отчёта — пайп, а не рассинхронизация.**
    `ssh host "bash script.sh 2>&1 | tail -20"` возвращает код `tail`, а не скрипта:
    `EXIT=0` печатался и на упавшей сборке. Свежий контейнер усугублял — сначала качает
    зависимости и по выводу похож на работающий.
  - **Порядок, который надо соблюдать:** `scp` всех правок → `md5sum` на сервере и
    локально → `go build ./...` **отдельной строкой** с `echo $?` сразу после неё, затем
    так же `go vet` и `go test`. Пайп допустим только для вывода, никогда — для кода
    выхода.
  - **Признак, который вскрыл случай:** покрытие не содержит новой функции
    (`go tool cover -func`). Если функции нет в отчёте, значит проверялся не тот код —
    сверять файлы, а не перезапускать тесты.
  - После синхронизации прогон на реальном коде: `BUILD=0`, `VET=0`, `ok`,
    `pendingRowDecision` 100%.
- План (Этап 1, register.go) обещал «seed справочников» при старте — **не реализован**
  (есть только seedOwner). Справочники labs/methods/objects при первом старте пусты,
  заполняются через API (POST labs/methods — admin, POST objects — editor). Отмечено в плане ⚠️.
- `currentEmail` возвращает "" без токена — всегда вызывается после `requirePerm`, деградации нет.

### Найденные дефекты (ревью 2026-08-18) — исправлено

1. **Нетранзакционное создание заявки** (`handleCreateRequest`): при неверном `method_id`
   заявка уже вставлена, методы — нет → «битая» заявка в БД. Исправлено: всё создание
   (INSERT + reconcileMethodsTx) обёрнуто в `BEGIN/COMMIT` с `defer Rollback`.
2. **`randomID` на `/dev/urandom`**: при провале чтения возвращал `0000...0` → коллизии
   ключей файлов в S3. Заменён на `crypto/rand.Read`.
3. **Мёртвый код**: `addRequestMethod` после транзакционного рефакторинга не вызывался —
   удалён (номер генерит `reconcileMethodsTx`).

### Замечания (не критично, на усмотрение)

- `s3.go Put/Get`: `ctx` параметра не используется (rclone CLI без ctx) — запрос не
  отменяется при таймауте HTTP. Совместимо с documents-service.
- `files.go handleUploadFile`: если `request_id` указан, но заявки нет — файл уже загружен
  в S3, в БД не привязан (осиротевший объект). Проверка существования есть, но без FK.
- `pushUpdate` (sync.go): обновление заявки и reconcile методов — в разных транзакциях;
  при сбое reconcile заявка уже обновлена. Низкий риск (ошибки там — только неверный
  method_id, маловероятно при LWW).
- `go.mod` без `go.sum` — в Dockerfile `GOFLAGS=-mod=mod` доскачает/создаст его при сборке
  (нужна сеть на сервере); при желании закоммитить go.sum после первой сборки.
- `handleCreateRequest`: `nextSeq` вызывается до транзакции — при откате заявки номер
  «сгорает» (не переиспользуется). Это соответствует дизайну (монотонный, не переиспользуется).
- `handleUpdateRequest`: `effProjectID` использует новый `project_id` из того же PATCH —
  номера для новых методов строятся от нового проекта (существующие заморожены), ок.
- Проекты в pull отдаются всем viewer (без фильтра видимости) — по дизайну (общие
  справочники), отличие от requests (там фильтр).

## Триггеры почтового приёма на проекте + смена родительского проекта (2026-09-02)

Часть работы над «ЦУП Веб» (веб-порталом sbe-requests/sbe-photobank), прямой запрос
пользователя — при разборе оказалось, что маршрутизация писем без ЕКН в проект EML
годами работала лишь наполовину.

- **Найден и исправлен баг**: `emailIngestConfig.defaultProjectCode`
  (`LAB_MAIL_DEFAULT_PROJECT_CODE`) читался из env **один раз при старте процесса**
  (`loadEmailIngestConfigCore`) и жил в памяти до следующего `docker compose up
  --build lab`. Если письмо без ЕКН обрабатывалось в окне между рестартом контейнера
  и обновлением `.env`/приложением значения через `app_env_pending`, заявка уходила
  с `project_id=NULL` и черновым номером `0-NNN/yyyy-...` — ровно то, что уже
  случалось на проде (WP7, 2026-08-29, «мигрировано 59+13 заявок ручным UPDATE»)
  и продолжало происходить точечно после (заявки 1519, 1535 — обе перепривязаны к
  EML вручную, номер не переиздавался, чтобы не плодить дублей уже отправленных
  клиенту). Исправление: `defaultProjectCode()` — свободная функция, читает
  `os.Getenv` заново на каждое письмо (`email_ingest.go`), поле `defaultProjectCode`
  убрано из `emailIngestConfig`.
- **Триггеры проекта** (`projects.mail_trigger_ekn`/`mail_trigger_sender`, TEXT,
  default `''`): заявка без своего ЕКН-автопроекта, поступившая по почте,
  маршрутизируется в проект с подходящим триггером — точный ЕКН образца или
  отправитель/домен (`mail_trigger_sender` вида `"@company.ru"` — суффиксное
  совпадение домена, иначе точное совпадение адреса). Приоритет (решение
  пользователя): явный триггер проекта → есть ЕКН (свой автопроект по коду ЕКН,
  как раньше) → `LAB_MAIL_DEFAULT_PROJECT_CODE` (EML). Реализация:
  `findProjectByMailTrigger`/`matchesMailSenderTrigger` (`requests.go`), вызывается
  в начале резолва проекта в `applyApplicationEmail` (`email_ingest.go`), ДО веток
  ЕКН/default. `Project` (`projects.go`) += `MailTriggerEkn`/`MailTriggerSender`;
  `handleCreateProject`/`handleUpdateProject`/`loadVisibleProjects` — читают/пишут
  оба поля (в update — `*string`, `nil` = не менять, явная `""` — снять триггер).
  UI — оба клиента: `sbe-requests` (форма проекта в плагине) и `sbe-web` (портал).
- **Смена родительского проекта после создания**: `handleUpdateProject` и раньше
  принимал `parent_id`, просто ни один клиент не давал его поменять (плагин задаёт
  только при создании). «ЦУП Веб» стал первым клиентом, открывшим это в UI — без
  защиты от цикла проект можно было сделать потомком самого себя/своего же потомка.
  Добавлена `projectAndDescendants` (зеркало `photo-service` `folderAndDescendants`)
  + проверка в `handleUpdateProject` до `UPDATE` (400 на цикл). Плагин тоже получил
  этот же select в форме редактирования проекта (см. `sbe-requests/AGENTS.md`).
- Миграция: `ALTER TABLE projects ADD COLUMN IF NOT EXISTS mail_trigger_ekn/
  mail_trigger_sender TEXT NOT NULL DEFAULT ''` (`main.go`). Бэкфилл: `UPDATE
  requests SET project_id=2 WHERE id IN (1519,1535)` — разовый, вручную, не через
  миграцию (не общий случай).
- `go build`/`go vet`/`go test` — чисто. Задеплоено (`docker compose up -d --build
  lab`), health ok, колонки подтверждены (`information_schema.columns`), сценарии
  проверены вручную (триггер ЕКН/отправителя, клэмп цикла на смене родителя).

## Оборудование: единая роль, цикл-защита, оповещения о поверке (2026-09-03)

Backend-часть серии UX/модель-фиксов модуля «Оборудование» sbe-lims (клиентская
часть, полная мотивация — `sbe-lims/AGENTS.md`, запись 2026-09-03).

- **`equipment.type`** (`'main'\|'auxiliary'`, DEFAULT `'main'`, CHECK) — единая роль
  оборудования, заменяет прежний per-method выбор в `method_equipment.role`
  (`method_equipment` НЕ переписан — эта колонка используется `calibration_curve.go`,
  переписывать было рискованно). Вместо этого `handleUpdateEquipment`
  (`lims_refs.go`) при смене `type` синхронно обновляет
  `UPDATE method_equipment SET role=$type WHERE equipment_id=$id`, а
  `handleSetEquipmentMethod` (`equipment_ext.go`) больше не принимает `role` от
  клиента — сам подставляет `equipment.type` при INSERT. Бэкофилл при накате
  миграции: оборудование с ролью `'auxiliary'` хотя бы на одной связи и НИ одной
  `'main'` — считается вспомогательным, остальное — на дефолте `'main'`.
- **Защита от циклов** в `handleAddEquipmentAuxiliary` (`equipment_ext.go`) —
  ограничение вложенности `equipment_links` в один уровень снято на клиенте
  (цепочки любой глубины), поэтому сервер сам не даёт замкнуть граф: рекурсивный
  CTE проверяет, не входит ли будущий «основной» в список потомков будущего
  «вспомогательного» — если входит, 400 `"привязка образует цикл"`.
- **`equipment.verification_expiry_date`** (DATE, nullable) — срок окончания
  действия акта поверки, вводится вручную (в отличие от `next_calibration`,
  который сервер сам считает из `calibration_interval_months` + журнала).
- **Новый файл `equipment_notify.go`** — точная калька
  `sbe-documents/documents-service/notify.go`: таблицы
  `equipment_notify_settings` (id=1, enabled/days/recipients) и
  `equipment_notifications` (дедуп-лог `equipment_id+day+email`),
  `startEquipmentNotifyJob()` — тикер раз в 6ч (запущен из `main()` рядом с
  `startEmailIngest`), `checkEquipmentNotifications()` шлёт письма через уже
  готовый `sendMailWithAttachment` (`outbound_email.go`, те же
  `LAB_MAIL_*`/`LAB_SMTP_*` креды). Роуты — `GET/POST
  /api/lab/equipment-notify-settings` (`requirePerm("admin")`).
- `sbe-lims-mobile` не затронут — обращается к `equipment/{id}/methods` только
  GET'ом, JSON-контракт ответа не менялся (`role` в `EquipmentMethodLink`
  по-прежнему присутствует, просто теперь всегда равен `equipment.type`).
- `go build ./...`/`go vet ./...` — чисто. **Не задеплоено** — только локальная
  сборка на ветке `backend`; миграции применятся при следующем
  `docker compose up -d --build lab`. Живой E2E не проводился.

## Зеркалирование фото испытаний в Фотобанк — довязка (2026-09-04)

`photobank_client.go` + юнит-тесты (`photobank_client_test.go`) существовали уже с
2026-09-01 (см. `docs/superpowers/specs/2026-09-01-sbe-lims-photobank-mirror-design.md`),
но никогда не вызывались из `saveResultSeries` — несмотря на чистые `go build`/`go vet`/
`go test`, функция была мёртвым кодом (не выполнялась ни разу). Обнаружено и довязано по
прямому запросу пользователя, который считал задачу уже закрытой.

- `saveResultSeries` (`results.go`) — сразу после `applyAggregatedFormulas`: диф
  `beforeValues`/`values` по 4 фото-полям (`changedPhotoFields`), на каждое новое/
  изменившееся значение — `go mirrorPhotoToPhotobank(context.WithoutCancel(ctx), ...)`,
  best-effort, не блокирует сохранение результата испытания.
- Легаси-импорт (`who=="legacy-import"`, см. `import_legacy_results.go`) явно исключён —
  по спеке зеркалируются только фото, загруженные ПОСЛЕ включения функции, не перенесённые
  исторические.
- Три фото с шаблонным названием «Заявка X, серия N, до/после испытания», уже видимые в
  Фотобанке (`Испытания/Лаборатория пожарных испытаний`) на момент этой сессии — НЕ
  результат работы этого кода (проверено: полный поиск по всей git-истории, `git log --all
  --pickaxe-regex -S"photobank"`, не находит ни одного коммита с вызовом в `results.go`);
  похоже, загружены вручную по той же конвенции именования, пока автоматизация не была
  подключена — не считать их подтверждением работоспособности автоматического пути.
- `go build ./...`/`go vet ./...`/`go test -count=1 ./...` — чисто. **Не задеплоено** —
  только локальная сборка на ветке `backend`. Живой E2E пока невозможен — испытаний с фото
  после включения функции ещё не было; проверять на первом же реальном сохранении фото
  серии после деплоя (папка `Испытания/<лаба>` в Фотобанке должна пополниться сама).

## Зеркалирование в Фотобанк было вызвано, но никогда не срабатывало для мобильных фото + защита photo_before/photo_after от затирания (2026-09-24)

Живая жалоба: испытатель на планшете (ЛИМС Мобайл) поймал «s3 error» при загрузке
фото. Разбор ошибки — внешний сбой (см. следующий раздел), но попутно нашёлся
настоящий баг в зеркалировании из раздела выше: вызов был на месте с 2026-09-04, но
**никогда не находил изменений** для обычных фото мобильного приложения.

- **Причина**: `photo_before`/`photo_after` — ОТДЕЛЬНЫЕ колонки `measurement_results`
  (не внутри `values`), это явно задокументировано в `email_ingest.go` («photo_before/
  photo_after ЗДЕСЬ не перечислены... applyResultPayload ОТДЕЛЬНО... кладёт их в
  измеренные photo_before/photo_after колонки»). Но `changedPhotoFields(beforeValues,
  values)` в `saveResultSeries` сравнивал именно `values` (карту атрибутов формы) — ключей
  `photo_before`/`photo_after` там нет НИ У ОДНОГО вызывающего кода, ни у мобильного
  апсерта, ни у почтового. Реально мог сработать только для `photo_before_test`/
  `photo_after_test` — другой, отдельной пары атрибутов формы, не того, что льёт пикер
  мобильного приложения.
- **Смежный, более серьёзный баг, найден в той же сессии**: `sbe-lims-mobile`
  (`mobile-lims-view.ts`) при КАЖДОЙ перерисовке формы серии (переключение на другую
  серию и обратно — `redrawForm`) инициализировал `photoBeforeUrl`/`photoAfterUrl`
  пустой строкой, не подставляя уже сохранённое фото из `existingSeries`. Сервер писал
  что пришло, безусловно (`photo_before = EXCLUDED.photo_before`). Итог: повторное
  сохранение уже сфотографированной серии (даже ради правки несвязанного поля) могло
  молча стереть снимок из протокола — тот же класс бага, что чинил `carryOverUnownedValues`
  2026-09-21 для обычных значений формы, просто эти две колонки лежат отдельно от `values`
  и тот перенос их не касается.
- **Фикс в `saveResultSeries`**: перед апсертом теперь читаются СТАРЫЕ `photo_before`/
  `photo_after` тем же запросом, что уже читал старые `values`; пустая строка от клиента
  больше не затирает сохранённое (то же «пусто — не трогать», что у `report_date` и т.п.).
  `changedPhotoFields` теперь сравнивает правильные старое/новое значения (собраны в
  одноразовые карты поверх `beforeValues`/`values`, сама функция не менялась — она общая
  и уже была покрыта тестами).
- Мобильный клиент (`sbe-lims-mobile` 0.1.19) — предзаполняет `photoBeforeUrl`/
  `photoAfterUrl` из `existingSeries` и показывает превью уже прикреплённого фото при
  открытии формы; это снимает практический повод для бага (испытатель больше не видит
  пустой пикер там, где фото уже есть), но именно данные защищает СЕРВЕРНЫЙ фикс выше.
- `go build`/`go vet`/`go test ./...` — чисто, регрессий в существующих тестах
  `changedPhotoFields` (`photobank_client_test.go`) нет.
- Дизайн зеркалирования (2026-09-01) и мобильного пикера этот фикс не меняет —
  только починка триггера и защита колонок от затирания.

## «s3 error» на самом деле — смена адреса S3-шлюза хостером, не сетевая авария (2026-09-24)

Тот же разбор, что выше: DNS для `s3.firstvds.ru` (через который сервис ходит в S3 по
rclone) с утра отдавал NXDOMAIN. Прямой запрос авторитетных NS `firstvds.ru`
(`ns1/ns2.ddos-guard.net`) подтвердил — не кэш и не наша конфигурация. По наводке
пользователя («в панели управления S3 определяется другой адрес») нашли: хостер завёл
новый адрес шлюза `firsts3.ru` (сертификат `*.firsts3.ru` выпущен ещё 25 августа —
за месяц до отключения старого имени) и **сегодня утром убрал DNS-запись старого
`s3.firstvds.ru`** без предупреждения. Проверено авторизованным rclone (боевые ключи) —
`firsts3.ru` отдаёт тот же бакет `sbe-doc`, те же файлы.

**Исправлено и уже задеплоено** (не через это репо — прямая правка `/opt/mailers/.env`
на сервере, не в git): `S3_ENDPOINT=https://s3.firstvds.ru` → `https://firsts3.ru`.
Эта переменная общая на пять сервисов (`lab`, `photo`, `documents`, `agent`, `kb`) —
пересозданы все пять контейнеров разом. Проверено end-to-end: `GET /api/lab/file-redirect`
на файле, который утром падал с DNS-ошибкой, теперь отдаёт 302 → `firsts3.ru` → 200,
верный `Content-Type`/размер. Резервная копия `.env` — `.env.bak-20260924-s3endpoint`
рядом на сервере.

**Вывод в общую копилку**: «остальные данные уходят, а фото — нет» с ошибкой S3 не
обязательно значит временный сбой сети — стоит явно проверять, не сменился ли у
хостера сам адрес шлюза (сравнить с тем, что показывает его панель управления), прежде
чем считать это внешней аварией, с которой можно только подождать.

## Буфер загрузки при недоступности S3 (2026-09-24)

По итогам разбора двух разделов выше — пользователь запросил защиту от будущих
подобных случаев: если S3 всё-таки станет недоступен, файл должен приниматься на
локальный диск сервера и дозаливаться в S3 сам, без участия человека и без потери
попытки загрузки. Прошли полный цикл брейншторминга, дизайн —
`docs/superpowers/specs/2026-09-24-s3-upload-buffer-design.md`, план —
`docs/superpowers/plans/2026-09-24-s3-upload-buffer-plan.md`. Тот же механизм внедрён
и в `photo-service` (см. его `AGENTS.md`) — по образцу уже работающего там
`pending_deletes` (`cleanup.go`).

- Новая таблица `pending_uploads` (`key`, `file_size`, `queued_at`, `attempts`,
  `last_error`) — миграция в `main.go`.
- `S3Store` (`s3.go`): `bufferDir`/`bufferMaxBytes` (env `UPLOAD_BUFFER_DIR`/
  `UPLOAD_BUFFER_MAX_BYTES`, по умолчанию 10 ГБ), `rcloneArgs` теперь принимает
  `context.Context` и вызывает `exec.CommandContext` с таймаутом 25 сек — раньше
  контекст в `exec.Command` не пробрасывался вовсе, зависшее (не мгновенно отказавшее)
  соединение держало бы HTTP-запрос неограниченно долго. 30-секундное «остывание»
  после неудачи — следующие `Put` этот срок сразу уходят в буфер, не дожидаясь
  повторного таймаута при затяжной аварии.
  - `Put`: лимит буфера проверяется ДО записи (сумма из `pending_uploads`), при
    превышении — `ErrBufferFull` (`handleUploadFile` отвечает 503 понятным текстом,
    не общим «s3 error»); при ошибке `rclone` — байты на диск + строка в очередь +
    толчок воркера, вызывающему коду — штатный успешный ответ с тем же ключом/URL.
  - `Get`: сначала `os.Stat` буфера, потом (если пусто) — S3 как раньше. Это же
    автоматически чинит `mirrorPhotoToPhotobank`/`fetchPhotoBytes` — отдельных правок
    не потребовалось.
- `upload_buffer.go` (новый файл) — фоновый воркер (`startUploadFlushWorker`, тикер
  2 мин + канал-«толчок» + проход при старте, тот же приём, что у `cleanup.go`
  photo-service), `GET /api/lab/buffer/status` (admin) — количество/суммарный
  размер/возраст самой старой записи/«застрявших» (после 50 неудач подряд файл и
  строка остаются на месте, просто выходят из автоматических попыток).
- `files.go` (`handleFileRedirect`) — если ключ ещё в буфере, отдаёт байты напрямую
  (200, `Content-Type` по расширению ключа), не пытаясь получить presigned-ссылку
  на объект, которого в S3 ещё нет.
- `go build`/`go vet`/`go test ./...` — чисто, `gofmt -l` пуст. Юнит-тесты на чистую
  логику (`upload_buffer_test.go`: `bufferPath`, «остывание»). Живой E2E на сервере
  не проводился (после фикса `S3_ENDPOINT` в этой же сессии реальной аварии для
  проверки уже не было) — стоит проверить после деплоя временной подменой
  `RCLONE_CONFIG` на нерабочий эндпоинт, как описано в спеке.
- **Bind-mount на хосте** (`/opt/mailers/lab-service/upload-buffer/`), переменные
  окружения и `docker-compose.yml` — в `sbe-core` (ветка `backend`), см. его AGENTS.md.
  Каталог создаётся деплой-скриптом (`scripts/lab_deploy.sh`), если его ещё нет.
- Версия плагина `sbe-lims` НЕ поднимается — правка только бэковая.

## Легенда графика — подрисуночная подпись под графиком, не список внутри поля (2026-09-24)

Живая жалоба: у метода ГГ несколько каналов датчика (4 термопары + средняя +
производная — 6 серий на одном графике), и легенда, введённая 2026-08-29 (см. раздел
выше, «Фикс: легенда графика с несколькими сериями») как список ВНУТРИ поля графика
(правый верхний угол), при таком числе серий перекрывала половину данных.

- `charts.go`: старый `drawLegendBox` убран целиком, вместо него — `layoutLegendRows`
  (жадный перенос элементов по ширине, чистая функция) + `legendCaptionHeight` +
  `drawLegendCaption` (рисует строки легенды центрированными ПОД графиком, после
  подписи оси X). Высота изображения (`totalH` в `renderChart`) теперь растёт под
  подпись — считается ДО создания `image.NewRGBA`, поэтому легенда никогда не
  обрезается и не накладывается на область данных, сколько бы строк ни потребовалось.
- Проверено визуально (временный PNG, локально) на 1-строчном и 2-строчном (длинные
  подписи) случаях — легенда чисто переносится, поле графика остаётся свободным.
  Закреплено регрессионными тестами в `charts_test.go`: `TestLayoutLegendRowsWrapsByWidth`,
  `TestLegendCaptionHeightEmptyIsZero`, `TestRenderChartLegendCaptionGrowsImageNotPlot`
  (декодирует настоящий PNG и сверяет, что высота выросла ровно на расчётную высоту
  подписи, а ширина не изменилась).
- `go build`/`go vet`/`go test ./...` — чисто, `gofmt -l` пуст.
- Правка касается ЛЮБОГО графика, построенного `renderChart` (не только метода ГГ) —
  функция общая на все методы лаборатории.
