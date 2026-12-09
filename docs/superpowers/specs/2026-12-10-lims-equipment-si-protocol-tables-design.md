# ЛИМС: таблицы оборудования и средств измерения в протоколе

Дата: 2026-12-10. Статус: согласовано (макет — `docs/mockups/2026-12-09-equipment-si-tables-mockup.html`).

## Задача

В конфигурацию протокола добавить данные оборудования и калибровки. В окне выбора
колонок таблицы — отдельная группа «Оборудование и калибровка». Форма — как в реальном
протоколе № 00 ск/и-2026, раздел 5: две таблицы, «Список оборудования» и «Список средств
измерения».

## Решения пользователя

1. Данные печатаются только таблицами; инлайн-плейсхолдеры не добавляются.
2. «Инвентарный номер» — существующее поле `equipment.code` (оно же на QR-этикетке).
3. Разделение таблиц — по текущему `equipment.type`: `main` → «Список оборудования»,
   `auxiliary` → «Список средств измерения».
4. «Госреестр №» остаётся в наименовании, отдельного поля нет.
5. В справочник оборудования добавляются три поля: `serial_number`,
   `measurement_range`, `accuracy` (погрешность / класс точности / цена деления).

## Модель данных

`equipment` += `serial_number TEXT NOT NULL DEFAULT ''`,
`measurement_range TEXT NOT NULL DEFAULT ''`, `accuracy TEXT NOT NULL DEFAULT ''`.
Миграции — идемпотентные `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` в `main.go`.

## Узлы документа

Два новых типа `RichNode.type` (новых полей в структуре нет — `Type` уже свободная строка):

- `equipment_table` — «Список оборудования»;
- `si_table` — «Список средств измерения».

Колонки — существующий `TableColumn`: `kind="sequential"` (№ п/п) и
`kind="equipment"` с `attribute_id` из каталога полей. Подписи переопределяются `label`.

Поля оборудования: `name`, `code` (инвентарный), `serial_number`,
`verification_expiry_date` (дата следующей аттестации / очередной поверки), `type`,
`status`, `location`, `responsible`, `commissioned_at`, `service_life`,
`verification_cert_number`, `verification_cert_date`, `verification_act_number`,
`verification_act_date`, `last_calibration`, `next_calibration`,
`calibration_interval_months`. Только для СИ: `measurement_range`, `accuracy`.

Поля калибровки: `calibration.date`, `calibration.amb_temp`, `calibration.amb_pres`,
`calibration.amb_moist`, `calibration.result`, `calibration.attr.<id>` для каждого
`calibration_attribute` метода, кроме `data_type="curve"`.

## Строки

- `equipment_table`: основное оборудование метода (`method_equipment.role='main'`,
  упорядочено по коду) — как в реальном протоколе, где перечислены печь, шкаф,
  приспособление и фотоаппарат, а не только установка из серии. `equipment_id` серий
  дополняет список единицами, которых нет в привязке (легаси); если привязки и серий
  нет — единственное «Основное» метода.
- `si_table`: привязанные вспомогательные приборы (`equipment_links`) каждого
  основного, в порядке основных, с дедупликацией.
- Пустой набор строк — таблица не печатается.

## Калибровка

Единая дата испытания на заявку: последняя серия с `values.exp_date` →
`requests.exp_date` → `requests.created_at` (не `time.Now()` — документ должен быть
детерминированным). Поддерживаются форматы `YYYY-MM-DD` и `DD.MM.YYYY`. Для каждого
прибора (основного и вспомогательного) берётся калибровка, действовавшая на эту дату.

Запись журнала: последняя с `calibrated_at <= дата`, порядок
`(method_id = $2) DESC, calibrated_at DESC, id DESC`, допускается `method_id IS NULL`.
Нет записи — пустые значения (не прочерк).

## Рендер

`renderEquipmentTableHTML` / `renderEquipmentTableDocx` по образцу `static_table`:
заголовок, строка номеров колонок, строки данных; в DOCX обязательный `w:tblGrid`;
подписи — из `TableColumn.label` либо дефолтный каталог. Пустая таблица не рендерится.

## Загрузка

Один раз в `buildProtocol`: `loadSeriesValuesWithSeriesNum` дополняется `equipment_id`;
новый `protocol_equipment.go` собирает `equipmentRows`/`siRows` в `placeholderCtx`.
В `resolvePlaceholder` обращений к БД нет.

## Файлы

- `src/types/lims.ts` — `RichNode.type`, `TableColumn.kind`, `Equipment` + 3 поля.
- `src/services/sync.service.ts` — типы create/update оборудования.
- `src/ui/block-editor.ts` — каталоги полей, конструктор двух таблиц, `calibrationAttrs`.
- `src/ui/lims-view.ts` — передача `calibration_attributes`, поля формы оборудования.
- `lab-service/main.go` — миграции.
- `lab-service/lims_refs.go` — `Equipment` + CRUD-поля.
- `lab-service/results.go` — `equipment_id` в сериях, комментарии моделей.
- `lab-service/protocol_equipment.go` — сбор строк и калибровок.
- `lab-service/protocol.go` — `placeholderCtx`, ветки рендера, вызов загрузки.
- `lab-service/openapi.yaml` — поля схемы `Equipment`.
- Тесты: `protocol_equipment_test.go`, дополнения `protocol_test.go`.

## Совместимость и выкладка

Opt-in: пока таблица не добавлена, протоколы не меняются. Новый `Type` переживает
round-trip `PATCH → GET`. Нужны пересборка контейнера `lab` и выпуск плагина; версия —
по команде «Фиксируй».