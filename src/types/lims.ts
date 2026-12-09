/** Типы плагина «ЛИМС» (sbe-lims). Модель совместима с lab-service. */

/** Лаборатория. Внешняя (type='external') не существует самостоятельно —
 * parent_lab_id указывает на внутреннюю, обязателен при создании внешней. */
export interface Lab {
  id: number;
  code: string;
  name: string;
  description: string;
  type: string;
  parent_lab_id: number;
  /** Автоотправка письма заказчику (+ дубль в LPITrack, если у заявки есть
   * external_id) при переходе заявки этой лабы в completed (2026-08-28, WP2). */
  auto_send_email: boolean;
  /** Ручной адрес служебных писем (дубль в LPITrack при completed, уведомление о
   * взятии в работу) — приоритетнее общей настройки сервера (2026-08-29). Пусто —
   * используется настройка сервера. Адрес заказчика этого поля не касается. */
  service_email: string;
  created_at: string;
  updated_at: string;
}

/** Одна строка журнала отправленных писем заявки (2026-08-28, WP2). */
export interface SentEmail {
  id: number;
  request_id: number;
  recipient_type: 'customer' | 'lpitrack' | 'lpitrack_processing';
  recipient_address: string;
  sent_at: string;
  success: boolean;
  error: string;
  triggered_by: 'auto' | 'manual';
  /** Состояние отправки (2026-10-19): pending — в очереди, отправляет воркер;
   * sent — ушло; failed — попытки исчерпаны (см. last_error). */
  status: 'pending' | 'sent' | 'failed';
  attempts: number;
  last_error: string;
  with_attachment: boolean;
}

/** Ответ POST /requests/{id}/send-email (2026-10-19): ручка только ставит
 * письма в очередь. already_queued — такая отправка уже ждёт воркера. */
export interface SendEmailResult {
  ok: boolean;
  queued: boolean;
  already_queued: boolean;
}

/** Одна строка журнала изменений заявки/результатов (2026-08-29, WP8) — узкий
 * охват: смена статуса заявки + создание/правка серий результатов (полный
 * снимок values до/после, не per-field diff, см. спеку). Поля старого/нового
 * статуса ИЛИ метода/серии/снимков — заполнены в зависимости от `kind`. */
export interface AuditLogEntry {
  id: number;
  request_id: number;
  kind: 'status' | 'result_created' | 'result_updated';
  who: string;
  created_at: string;
  old_status?: string;
  new_status?: string;
  method_id?: number;
  series_num?: number;
  values_before?: Record<string, unknown>;
  values_after?: Record<string, unknown>;
}

/** Заявка (видимая лаборатории). 1 заявка = 1 метод (метод и номера прямо в
 * строке, как в lab-service/sbe-requests после декомпозиции 2026-08-18). */
export interface LimsRequest {
  id: number;
  number_seq: number;
  number_year: number;
  title: string;
  description: string;
  object_id: number;
  project_id: number;
  group_id: number;
  owner_email: string;
  status: string;
  priority: string;
  test_purpose: string;
  ekn: string;
  /** Номер из legacy-системы (email-трекер LPITrack, «LPIZAYAVKINAPRO-<N>») —
   * для заявок переходного периода миграции; у новых заявок пусто. */
  external_id: string;
  /** Метод испытаний (1 заявка = 1 метод). */
  method_id: number;
  /** Конкретная лаборатория из lab_ids метода, выбранная при создании заявки
   * (2026-08-19, заменяет старую external_lab_id — методы теперь могут принадлежать
   * нескольким лабам, поэтому заявка обязана явно фиксировать одну). */
  lab_id: number;
  /** Номер заказчику: {projectCode}-{NNN}/{yyyy}-{labCode}-{methodCode}. */
  customer_number: string;
  /** Номер лаборатории: {NNN}/{yyyy}-{methodCode}. */
  lab_number: string;
  /** Системные атрибуты (2026-08-23) — испытатель/даты/условия среды, общие для
   * ЛЮБОГО метода; заполняются формой испытателя, не через MethodAttribute
   * per-method (см. AGENTS.md, «Системные атрибуты»). Пусто/0, пока их не
   * ввели (автоматический приём результатов по почте отключён 2026-11-19). */
  inventor_id: number;
  report_date: string;
  samples_in_date: string;
  exp_date: string;
  amb_temp: string;
  amb_pres: string;
  amb_moist: string;
  /** Kanban-доска «Очередь лаборатории»: email испытателя (lab_members.email,
   * lab_operator/lab_admin лабы заявки) — назначает руководитель лабы, либо
   * испытатель забирает СЕБЕ неназначенную заявку из "new". Пусто — не назначено. */
  assigned_to: string;
  /** Момент перехода в status="completed" (не updated_at) — основа окна показа
   * в колонке "Завершённые" канбан-доски (10 рабочих дней). Пусто — не завершена. */
  completed_at: string;
  files: Array<{ file_key: string; file_name: string; file_size: number; file_url: string }>;
  created_at: string;
  updated_at: string;
}

/** Объект исследования (справочник lab-service; создание — в sbe-requests). */
export interface LabObject {
  id: number;
  name: string;
  description: string;
  characteristics: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

/** Проект (справочник lab-service; создание/правка — в sbe-requests, здесь
 * только чтение для отображения деталей заявки, как у заявителя). */
export interface LabProject {
  id: number;
  parent_id: number;
  code: string;
  name: string;
  description: string;
  is_ekn: boolean;
  group_id: number;
  owner_email: string;
  created_at: string;
  updated_at: string;
}

/** Telegram-канал правила уведомлений (2026-10-18). `thread_id` — тема
 * форум-супергруппы (message_thread_id): 0/нет — сообщение уходит в «General».
 * События — СВОИ у канала: один метод может слать «Создана» в один канал, а
 * «Выполнена» — в другой. Поля необязательны — у старых записей их нет, тогда
 * действуют флаги уровня правила. */
export interface TelegramChannel {
  chat_id: string;
  label: string;
  thread_id?: number;
  on_created?: boolean;
  on_completed?: boolean;
  with_attachment?: boolean;
}

/** Правило Telegram-уведомлений проекта для одного метода: один метод — одна
 * строка. Наследуется по дереву проектов с переопределением и исключением
 * (`deleted`). Настройка — раздел «Telegram» в lims-view.ts. */
export interface TelegramRule {
  method_id: number;
  deleted: boolean;
  channels: TelegramChannel[];
  on_created: boolean;
  on_completed: boolean;
  with_attachment: boolean;
}

/** Правило, действующее на проект по наследованию, с проектом-источником. */
export interface TelegramInheritedRule extends TelegramRule {
  source_project_id: number;
  source_project_name: string;
}

/** Строка журнала отправок Telegram по заявке (карточка заявки). */
export interface TelegramNotifyLogEntry {
  event: string;
  chat_id: string;
  status: string;
  attempts: number;
  last_error: string;
  created_at: string;
  sent_at?: string;
}

/** Группа участников (видимость заявок группы; создание — в sbe-requests). */
export interface LabGroup {
  id: number;
  name: string;
  owner_email: string;
  members: Array<{ email: string; role: string }>;
  created_at: string;
  updated_at: string;
}

/** Тип данных атрибута метода (конфигуратор методов, блок 1). "photo" — значение
 * хранится как URL (в перспективе — фото с мобильного терминала, загруженное в S3);
 * "boolean" (2026-08-22) — значение хранится как настоящий JSON true/false, в UI —
 * Да/Нет. */
/** "timeseries" (2026-08-24) — значение не число/текст, а весь ряд датчика целиком
 * ({time, channels, average_temp, derivative}) — заполняется автоматически из письма
 * прибора (synonyms на "mesure_data"), не вводится вручную. См. ChartConfig.kind —
 * единственный способ показать такой атрибут содержательно — через график. */
/** "curve" (2026-08-28, WP1 — калибровочная кривая) — ТОЛЬКО для
 * calibration_attributes (не input_parameters метода): значение — массив точек
 * {x,y}[], вводится вручную испытателем при калибровке (таблица точек, см.
 * renderCalibrationCurveField в lims-view.ts), не одно число. В отличие от
 * "timeseries" — редактируемый тип, не только источник для графика. Используется
 * DSL-формулой interpolate(x, {id}_xs, {id}_ys) метода (lab-service dsl.go/
 * calibration_curve.go) и автоматически графируется без отдельной настройки
 * (GET /equipment/{id}/calibrations/{calibration_id}/curve-chart/{attr_id}). */
/** "instrument_hash" (2026-09-05) — ТОЛЬКО для input_parameters метода
 * (не calibration_attributes): одноразовый hash с экрана/QR внешнего прибора
 * (см. instrument-buffer, lab-service results.go claimInstrumentBuffer). Не
 * настоящее хранимое значение показателя — маркер конфигурации "этому методу
 * нужно поле ввода hash в форме испытателя", исключается из пикеров
 * плейсхолдеров протокола/графиков (см. block-editor.ts, lims-view.ts) тем же
 * способом, что "timeseries". Не более одного такого атрибута на форму. */
export type AttributeDataType = 'text' | 'int' | 'float' | 'date' | 'time' | 'photo' | 'boolean' | 'timeseries' | 'curve' | 'select' | 'event_log' | 'instrument_hash';
/** Знак сравнения — пороговое правило классификации (условие на строку, 2026-08-22). */
export type ComparisonOperator = '==' | '!=' | '<' | '<=' | '>' | '>=';
/** Способ заполнения атрибута. "classification" (2026-08-22) — значение пишет
 * механизм правил классификации (applyClassification, lab-service): атрибут с
 * этим способом заполнения ДОЛЖЕН быть output_name хотя бы одного правила
 * классификации метода — проверяется в валидации (см. validateAttributesAndRules). */
export type AttributeFillMethod = 'manual' | 'instrument' | 'calculated' | 'classification';
/** Уровень атрибута: значение по каждой серии («данные эксперимента») или одно
 * значение на заявку+метод («агрегированные результаты»). */
export type AttributeLevel = 'experiment' | 'aggregated';

/** Простое агрегирование атрибута уровня "aggregated" без своей формулы — сервер сам
 * строит formulas-запись `{method}({source})` (lab-service, deriveFormulasFromAttributes).
 * "any"/"all" (2026-08-25, прямой запрос пользователя — заявка 287/2026, метод ГГ:
 * агрегация текстового Да/Нет-поля через числовой max падала) — логическая агрегация:
 * any — "Да", если хоть в одной серии "Да"; all — "Да" только если ВО ВСЕХ сериях
 * "Да" (т.е. "Нет", если хоть в одной серии "Нет"). См. lab-service dsl.go callExpr.eval. */
export interface AttributeAggregation {
  source: string;
  method: 'avg' | 'min' | 'max' | 'any' | 'all';
}

/** Атрибут метода — элемент methods.input_parameters. Единственный источник formulas
 * для расчётных/агрегированных атрибутов (сервер перестраивает formulas из этого
 * списка при каждом сохранении конфига). */
export interface MethodAttribute {
  id: string;
  name: string;
  data_type: AttributeDataType;
  fill_method: AttributeFillMethod;
  level: AttributeLevel;
  /** DSL-выражение — для fill_method="calculated" (в т.ч. агрегированные атрибуты со
   * сложной формулой, напр. калибровочная интерполяция). */
  formula?: string;
  /** Простая агрегация — для level="aggregated" без своей формулы. */
  aggregation?: AttributeAggregation;
  /** Альтернативные raw-имена этого атрибута (2026-08-21) — позволяет назвать
   * атрибут как удобно в конфигураторе без оглядки на то, как поле называется в
   * legacy-источниках (email-импорт от десктопной ЛИМС); при разборе писем
   * synonyms сопоставляются с id (см. email_ingest.go resolveResultKey) — теперь
   * это путь ручного fetch-mail. */
  synonyms?: string[];
  /** Варианты выбора (2026-08-28, WP3c) — значимо только при data_type="select";
   * рендерится как <select> в форме результатов испытания (renderFormField/
   * renderDesktopResultField), вместе с "boolean" (фиксированный ['Да','Нет'],
   * этому полю не нужен). */
  options?: string[];
}

/** Операнд правой части атомарного сравнения в правиле классификации
 * (2026-08-22v3): литеральное значение (число/текст/"Да"-"Нет"/показатель),
 * другой атрибут текущей записи, или «целевой показатель» заявки
 * (objects.characteristics.target_indicators, sbe-requests). Левая часть
 * сравнения НЕЯВНАЯ — см. ClassificationRule.subjects. */
export type Operand =
  | { kind: 'attribute'; id: string }
  | { kind: 'literal'; value: string | number }
  | { kind: 'target_indicator' };

/** Один атомарный тест «[оцениваемый атрибут] [знак] [сравнить с]» — строительный
 * блок ветки правила (см. ClassificationBranch). Левая часть НЕ упоминается
 * здесь вовсе (по прямой правке пользователя: схема условий должна быть одной
 * на всё правило, без привязки к конкретному атрибуту) — на исполнении сервер
 * подставляет туда значение текущей строки subjects (см. ClassificationRule). */
export interface ClassificationClause {
  operator: ComparisonOperator;
  compare_to: Operand;
}

/** Одна ветка правила — «Если [clauses, объединённые join], то показатель = grade».
 * `clauses` пустой/не задан — безусловная ветка («Иначе», без явного «Если»);
 * ставится последней в списке, заменяет старый неявный фолбэк/спец-поля. Ветки
 * проверяются ПО ПОРЯДКУ массива (сервер не пересортировывает), первая
 * совпавшая — результат. */
export interface ClassificationBranch {
  clauses?: ClassificationClause[];
  /** Как объединяются clauses при их больше одного — везде "И" или везде "ИЛИ"
   * (без вложенных групп — соответствует базовому AND()/OR() из Excel, к которому
   * апеллировал пользователь). По умолчанию "И". */
  join?: 'and' | 'or';
  grade: string;
}

/** Одна строка таблицы «Оцениваемый атрибут» / «Куда записать результат оценки»
 * (2026-08-22v3). Одна и та же схема условий (ClassificationRule.branches)
 * применяется К КАЖДОЙ строке ПО ОТДЕЛЬНОСТИ: значение input_attribute_id
 * подставляется как неявная левая часть во все clauses правила, результат
 * (grade совпавшей ветки) пишется в output_attribute_id. Строк может быть
 * несколько — по прямой формулировке пользователя: «прогоняем оба списка
 * через циклы», т.е. один и тот же набор условий проверяется отдельно для
 * каждой пары (оцениваемый атрибут, куда писать), без взаимного влияния строк
 * друг на друга. */
export interface ClassificationSubject {
  input_attribute_id: string;
  output_attribute_id: string;
}

/** Правило классификации (2026-08-22v3, по прямой правке пользователя — версия
 * v2 привязывала весь набор условий к ОДНОМУ output_name и не давала переиспользовать
 * одну и ту же логику для нескольких атрибутов сразу). Теперь: `branches` —
 * ОДНА схема условий «Если [оцениваемый атрибут] [знак] Б (И/ИЛИ …), то
 * показатель = значение», без упоминания конкретных атрибутов внутри самих
 * условий; `subjects` — динамическая таблица, определяющая, к каким парам
 * (оцениваемый атрибут → куда писать результат) эта схема применяется —
 * может быть несколько строк. Свод по нескольким сериям убран целиком (по
 * прямой правке пользователя) — значение атрибута берётся из текущей записи
 * как есть. Знаки `<`/`<=`/`>`/`>=` при сравнении ДВУХ показателей метода (оба
 * входят в determinable_indicators) трактуются как сравнение по позиции в этом
 * списке — первый введённый показатель считается «большим» (Г1,Г2,Г3,Г4 ->
 * Г1>Г2>Г3>Г4, подтверждено пользователем); иначе — обычное числовое сравнение. */
export interface ClassificationRule {
  branches: ClassificationBranch[];
  subjects: ClassificationSubject[];
}

/** Один ряд графика "по сериям" (kind не задан) — источник значений (id атрибута) +
 * подпись в легенде. */
export interface ChartSeriesConfig {
  source_param: string;
  label?: string;
}

/** Один ряд графика "по времени" (kind="timeseries", 2026-08-24) — НЕЗАВИСИМЫЙ ряд:
 * свой источник (атрибут data_type="timeseries") + свой канал внутри него. Список из
 * нескольких таких рядов, а не общий source_param+channels на весь график — по прямому
 * запросу пользователя учесть случай "два и более графика... ось X в одних единицах, но
 * пары X-Y не совпадают" (напр. будущий второй датчик с другой частотой опроса). */
export interface TimeseriesSeriesConfig {
  /** id атрибута data_type="timeseries", чьё значение — весь ряд {time, channels,
   * average_temp, derivative}. */
  source_param: string;
  /** какой под-ряд взять — имя канала ("channel_1" и т.п.) или "average_temp"/"derivative". */
  channel: string;
  label?: string;
  /** "y2" — рисовать по второй (правой) оси, со своим масштабом — для наложения ряда
   * другого порядка величины (напр. производная поверх температуры) на одно изображение
   * без взаимного искажения масштаба. Основная (левая) ось — когда не задано. */
  axis?: 'y2';
}

/** Конфиг графика — элемент methods.chart_configs (рендерится charts.go, свой
 * PNG без внешних зависимостей). Тип графика/оси/ряды — конфигуратор методов, блок 3. */
export interface ChartConfig {
  id: string;
  title?: string;
  chart_type: 'line' | 'scatter' | 'bar';
  /** "timeseries" (2026-08-24) — график ВНУТРИ одной серии по точкам датчика
   * (timeseries_series ниже), а не по сериям-повторам (обычный режим — kind не задан,
   * читает x_column/series_config как раньше). */
  kind?: 'timeseries';
  x_column?: string;
  x_label?: string;
  y_label?: string;
  /** Подпись второй (правой) оси Y — есть смысл только если хотя бы один элемент
   * timeseries_series ниже имеет axis:"y2". */
  y2_label?: string;
  /** Ручная настройка шкалы деления по каждой оси (2026-08-24, прямой запрос
   * пользователя: "для каждой оси нужна возможность настраивать точку начала
   * отсчёта и цену деления" — до этого авто-диапазон с отступом 10% мог утащить
   * шкалу в отрицательные значения, которых в данных не было). `*_axis_min` —
   * точка начала отсчёта (первое деление); `*_axis_step` — шаг между соседними
   * делениями. Оба поля у каждой оси независимо опциональны — пусто значит
   * "автоматически" (см. lab-service/charts.go resolveAxisTicks, единственное
   * место, которое их читает через chartAxisSpecFromConfig). */
  x_axis_min?: number;
  x_axis_step?: number;
  y_axis_min?: number;
  y_axis_step?: number;
  y2_axis_min?: number;
  y2_axis_step?: number;
  series_config: ChartSeriesConfig[];
  /** kind="timeseries": список независимых рядов для наложения на одно изображение. */
  timeseries_series?: TimeseriesSeriesConfig[];
}

/** Вид вывода — ровно три фиксированных (2026-08-22, по решению пользователя:
 * "ровно 3, простые галочки" вместо расширяемого списка шаблонов). Состав
 * "выписки" не зафиксирован программно — админ метода сам решает, что и в
 * каком виде туда включить. */
export type PresentationKind = 'ui' | 'excerpt' | 'protocol';

/** Источник плейсхолдера: "system" — заявка/объект (партия, материал, ЕКН,
 * заказчик и т.п. — см. SYSTEM_PLACEHOLDERS в block-editor.ts), "attribute" —
 * показатель метода. */
/** "heading_number" (2026-08-29, WP6, путь б) — не системное поле заявки и не
 * атрибут метода: сервер подставляет порядковый номер ЭТОГО БЛОКА среди
 * блоков (для текущего вида вывода — ui/excerpt/protocol), которые тоже
 * содержат этот плейсхолдер где-то в своём содержимом — счётчик общий на
 * блок (не на каждое вхождение), пользователь сам решает, куда его вставить
 * внутри вручную набранного текста (заголовок/абзац/пункт списка/ячейка). */
export type PlaceholderSource = 'system' | 'attribute' | 'heading_number';

/** Функция свёртки серий эксперимента в одно значение — обязательна для
 * атрибута уровня "experiment", используемого ВНЕ таблицы (2026-08-23, прямое
 * требование пользователя: динамические данные вне таблицы — только одно
 * значение). Внутри RichNode "table" агрегация не нужна — там одна строка на
 * серию. Для системных плейсхолдеров и атрибутов уровня "aggregated" не
 * применяется (там значение уже единственное). */
export type PlaceholderAgg = 'avg' | 'min' | 'max' | 'first' | 'last';

/** Инлайн-узел форматированного текста — обычный текст (с necessary bold/
 * italic/sup/sub) или плейсхолдер-чип. Зеркало Go InlineNode (results.go).
 * sup/sub — верхний/нижний индекс (2026-08-24, по запросу пользователя),
 * взаимоисключающие — UI не должен выставлять оба одновременно. */
export interface InlineNode {
  type: 'text' | 'placeholder';
  text?: string;
  bold?: boolean;
  italic?: boolean;
  sup?: boolean;
  sub?: boolean;
  source?: PlaceholderSource;
  attribute_id?: string;
  agg?: PlaceholderAgg;
}

/** Один столбец динамической таблицы (RichNode "table") — одна строка на
 * серию эксперимента, без агрегации. kind="series_no" — номер серии (1,2,3...)
 * как обычная колонка (раньше жёстко prepend-илась сервером без права
 * пользователя её убрать/переместить/переименовать, 2026-08-23).
 * kind="photo_before"/"photo_after" (2026-08-28) — top-level
 * measurement_results.photo_before/photo_after (загружаются через мобильные
 * пикеры «Фото до/после испытания»), НЕ атрибут метода — до этого фикса
 * протокол их вообще не рисовал (только фото-атрибуты data_type="photo"). */
export interface TableColumn {
  /** "sequential" (2026-08-29, WP5) — та же нумерация i+1, что series_no, но
   * своя дефолтная подпись «№ п/п» — для таблиц, где «Серия» не подходит
   * (напр. таблица оборудования, прямой запрос MVP-документа).
   * "equipment" (2026-12-10) — колонка таблиц «Список оборудования» /
   * «Список средств измерения» (RichNode.type equipment_table / si_table):
   * attribute_id — id поля каталога оборудования либо "calibration.*". */
  kind?: 'attribute' | 'series_no' | 'sequential' | 'photo_before' | 'photo_after' | 'equipment';
  attribute_id?: string;
  label?: string;
}

/** Один блочный узел форматированного текста внутри DocumentBlock.
 * align (2026-08-24) — выравнивание, применимо к paragraph/heading (не к
 * bullet_list/table/static_table — у списка свой маркер, у таблиц своя
 * структура). "static_table" (2026-08-24) — таблица, введённая пользователем
 * вручную (визуальный конструктор), в отличие от "table" (данные серий,
 * авто-заполняемые ячейки, столбцы из TableColumn) — здесь и структура
 * (строки/столбцы), и содержимое каждой ячейки задаются руками; `rows` —
 * строка → колонка → inline-содержимое ячейки (та же модель, что абзац —
 * ячейки сразу получают bold/italic/индексы/плейсхолдеры без отдельной логики). */
export interface RichNode {
  type: 'paragraph' | 'heading' | 'bullet_list' | 'table' | 'static_table' | 'equipment_table' | 'si_table';
  level?: 2 | 3 | 4;
  align?: 'center' | 'right' | 'justify';
  children?: InlineNode[];
  items?: InlineNode[][];
  columns?: TableColumn[];
  rows?: InlineNode[][][];
}

/** Один блок документа (напр. "Общая информация", "Результаты измерения
 * температуры") — форматированный текст с плейсхолдерами, собранный в
 * визуальном редакторе (2026-08-23, block-editor.ts). Заменяет секции полей
 * от 2026-08-22 — пользователь явно отверг модель "показать/скрыть атрибут"
 * как не подходящую для документа с реквизитами/описаниями/юридическим
 * футером (см. AGENTS.md). Видимость — ровно 3 фиксированных вида вывода
 * (не расширяемый список шаблонов, по решению пользователя), на уровне
 * ВСЕГО блока (не на уровне отдельных узлов внутри) — если для другого вида
 * нужен другой текст, это отдельный блок с другими галочками. 2026-09-04:
 * добавлен 4-й вид, "Справка" (show_in_help) — содержимое всплывающей
 * подсказки над "Не соответствует" в веб-портале; раньше подсказка ошибочно
 * переиспользовала show_in_excerpt ("выписка", другое назначение). */
export interface DocumentBlock {
  id: string;
  title: string;
  content: RichNode[];
  chart_id?: string;
  show_in_ui: boolean;
  show_in_excerpt: boolean;
  show_in_protocol: boolean;
  show_in_help: boolean;
}

/** methods.presentation — блоки форматированного текста. Фиксированные виды
 * вывода читают один и тот же список блоков, отличаясь только фильтром
 * show_in_ui/show_in_excerpt/show_in_protocol/show_in_help на блоке. */
export interface MethodPresentation {
  blocks: DocumentBlock[];
}

/** Один вводимый испытателем показатель эксперимента — конструктор схемы
 * (2026-08-22). Реальный фронт ввода для лаборанта (мобильный/веб) пока не
 * разрабатывается — здесь только описание формы. */
export interface OperatorFormField {
  attribute_id: string;
  label?: string;
  required: boolean;
  help_text?: string;
  /** Значение по умолчанию (2026-08-28, WP3c) — без DSL: "literal" — точное
   * значение (select/boolean/text/int/float), "today" — только для
   * data_type="date", сегодняшняя ЛОКАЛЬНАЯ дата устройства в момент открытия
   * формы. Применяется один раз при рендере, не переопределяет уже
   * существующее значение (правка серии). */
  default?: { kind: 'literal'; value: string } | { kind: 'today' };
  /** Условная видимость (2026-08-28, WP3c) — поле показывается, только если
   * условия истинны (logic="and" — все, "or" — хотя бы одно); field — id
   * ДРУГОГО поля этой же формы (не самого себя). Пересчитывается живо при
   * любом изменении формы; скрытое поле не попадает в отправляемые values. */
  visibility?: OperatorFormVisibility;
  /** Группа формы, которой принадлежит поле (2026-09-11) — id из
   * MethodOperatorForm.groups; пусто у полей вне групп. Порядок полей в списке
   * не меняется: группа рисуется на месте своего первого поля, поля одной
   * группы идут подряд (конфигуратор переставляет их при назначении группы). */
  group_id?: string;
  /** Рекомендуемые значения (2026-08-29, WP3c правка по живой жалобе) — только
   * для полей с обычным текстовым/числовым вводом (НЕ select/boolean — у тех
   * уже жёсткий список вариантов). Рендерится как кнопки-подсказки под полем:
   * клик подставляет точный текст в поле, само поле остаётся свободным вводом
   * (не select) — не даёт испытателю ошибиться в стандартной формулировке
   * (напр. "Асбоцементный лист, толщиной 10 мм"), но не запрещает другой текст. */
  suggestions?: string[];
}

/** Условие показа поля или группы формы (2026-08-28, WP3c; вынесено в
 * именованный тип 2026-09-11 — теперь его носитель не только поле, но и
 * группа). field — id ДРУГОГО поля этой же формы. */
export interface OperatorFormVisibility {
  logic: 'and' | 'or';
  conditions: Array<{ field: string; operator: ComparisonOperator; value: string }>;
}

/** Группа полей формы испытателя (2026-09-11, по итогам боевого применения
 * ЛИМС Мобайл на заявке 451/2026 — часть полей общая на все серии, и
 * переписывать их в каждой серии заново испытателю незачем). Дизайн:
 * docs/superpowers/specs/2026-09-11-sbe-lims-operator-form-groups-design.md.
 * Сервер группы НЕ интерпретирует — это клиентская схема рендера, как timer и
 * visibility; наследование значений выполняет мобильный клиент при вводе,
 * поэтому в БД у каждой серии остаётся полный набор значений и вывод
 * документов не меняется. */
export interface OperatorFormGroup {
  /** Стабильный идентификатор, на него ссылается OperatorFormField.group_id. */
  id: string;
  /** Заголовок блока; он же подставляется в кнопку «Показать <title>». */
  title: string;
  /** Предупреждать при отправке, если внутри есть незаполненные поля
   * (предупреждение, а не запрет — испытание важнее полноты формы). */
  required?: boolean;
  /** Поведение во 2-й и последующих сериях. 'expanded' (по умолчанию) — как
   * обычный набор полей; 'collapsed_inherit' — блок свёрнут за кнопкой
   * «Показать <title>», значения наследуются от ПРЕДЫДУЩЕЙ серии и уходят на
   * сервер независимо от того, раскрывал испытатель блок или нет. */
  next_series?: 'expanded' | 'collapsed_inherit';
  /** Условие показа всей группы — та же форма, что у отдельного поля. Скрытая
   * по условию группа не отправляется вовсе (в отличие от свёрнутой). */
  visibility?: OperatorFormVisibility;
}

/** methods.operator_form — схема формы для испытателя. */
export interface MethodOperatorForm {
  fields: OperatorFormField[];
  /** Группы полей (2026-09-11) — см. OperatorFormGroup. */
  groups?: OperatorFormGroup[];
  /** Таймер формы (2026-08-28, WP3c ч.2; переработано 2026-08-29 по живой
   * жалобе — единственная фиксированная кнопка "Зафиксировать событие" не
   * подходила: нужен настраиваемый список СОБЫТИЙ С РАЗНЫМИ НАЗВАНИЯМИ, у
   * каждого свой результат). Список именованных кнопок — каждая либо
   * заполняет 2 обычных поля и останавливает таймер ("capture" — напр.
   * "Зафиксировано воспламенение"), либо добавляет запись в лог наблюдений и
   * НЕ останавливает таймер ("log" — напр. "зафиксирована вспышка до 5 с").
   * Ссылается на УЖЕ существующие атрибуты метода по id, сам их не создаёт. */
  timer?: {
    buttons: Array<{
      label: string;
      action:
        | { kind: 'capture'; booleanFieldId: string; secondsFieldId: string }
        | { kind: 'log'; attributeId: string };
    }>;
  };
}

/** Метод испытаний (справочник lab-service). Может принадлежать нескольким
 * лабораториям (2026-08-19, method_labs many-to-many) — lab_ids заменяет старую
 * единичную lab_id. */
export interface LabMethod {
  id: number;
  code: string;
  name: string;
  lab_ids: number[];
  description: string;
  determinable_indicators: string[];
  /** Формируется сервером из input_parameters — не редактируется напрямую (2026-08-21). */
  formulas: Array<Record<string, unknown>>;
  classification: ClassificationRule[];
  chart_configs: ChartConfig[];
  input_parameters: MethodAttribute[];
  presentation: MethodPresentation;
  operator_form: MethodOperatorForm;
  /** «Параметры калибровки» (2026-08-26) — см. CalibrationAttribute. */
  calibration_attributes: CalibrationAttribute[];
  calibration_operator_form: MethodOperatorForm;
  /** Инструкция ИИ по составлению отчёта по испытанию (2026-10-16). Пусто —
   * отчёт собирается без ИИ-разделов (протокол + приложение со статистикой). */
  report_instruction: string;
  created_at: string;
  updated_at: string;
}

/** Результат измерения (строка = серия). */
export interface MeasurementResult {
  id: number;
  request_id: number;
  method_id: number;
  inventor_id: number;
  /** На каком экземпляре оборудования выполнено измерение (2026-08-28, WP1) — 0,
   * если не задано/не требовалось (у метода ровно одна единица "Основного"
   * оборудования, см. lab-service calibration_curve.go resolveSingleMainEquipment). */
  equipment_id: number;
  series_num: number;
  values: Record<string, unknown>;
  file_links: Record<string, unknown>;
  photo_before: string;
  photo_after: string;
  is_statistical_row: boolean;
  calculation_type: string;
  source_series_count: number;
  source_series_range: string;
  /** Кто создал/последний раз изменил серию (2026-08-29, WP4) — email или
   * "email-ingest" для серий, сохранённых разбором письма (архивные и ручной
   * fetch-mail; автоматический приём результатов отключён 2026-11-19); '' у
   * серий, созданных ДО этой доработки. Только для отображения — прав на основе
   * этого поля нет (см. renderSeriesList). */
  created_by: string;
  updated_by: string;
  created_at: string;
  updated_at: string;
}

/** Агрегированный результат на заявку+метод. */
export interface AggregatedResult {
  id: number;
  request_id: number;
  method_id: number;
  calculation_type: string;
  result_data: Record<string, unknown>;
  source_series_count: number;
  source_series_range: string;
  created_at: string;
  updated_at: string;
}

/** Испытатель. */
export interface Inventor {
  id: number;
  name: string;
  email: string;
  phone: string;
  department: string;
  position: string;
  created_at: string;
  updated_at: string;
}

/** Оборудование (2026-08-26 — эксплуатация/поверка/калибровка, см. AGENTS.md).
 * last_calibration/next_calibration считает сервер из EquipmentCalibration —
 * клиент их не редактирует напрямую. type — единая роль на всё оборудование
 * (заменяет per-method EquipmentMethodLink.role, см. AGENTS.md). */
export interface Equipment {
  id: number;
  code: string;
  name: string;
  /** Заводской номер (2026-12-10) — печатается в таблицах протокола
   * «Список оборудования» / «Список средств измерения». */
  serial_number: string;
  /** Диапазон измерений (2026-12-10) — только для средств измерения. */
  measurement_range: string;
  /** Погрешность / класс точности / цена деления (2026-12-10) — для СИ. */
  accuracy: string;
  location: string;
  responsible: string;
  last_calibration: string;
  next_calibration: string;
  status: string;
  commissioned_at: string;
  service_life: string;
  type: 'main' | 'auxiliary';
  verification_cert_number: string;
  verification_cert_date: string;
  verification_cert_file_url: string;
  verification_act_number: string;
  verification_act_date: string;
  verification_act_file_url: string;
  verification_expiry_date: string;
  calibration_interval_months: number | null;
  /** Явная привязка к лабе (2026-09-04, не выводится из привязанных методов) — null,
   * пока не назначена вручную через форму оборудования. Основа для per-lab резолва
   * EquipmentNotifySettings. */
  lab_id: number | null;
  created_at: string;
  updated_at: string;
}

/** Настройки оповещений о приближении срока поверки — одна запись НА ЛАБУ (lab_id),
 * lab_id=0 — общий/дефолтный ряд (2026-09-04, по прямому запросу пользователя: «у
 * каждой лаборатории могут быть свои сроки и свои получатели уведомлений», старые
 * общие настройки остаются fallback'ом). configured — true, только если для
 * запрошенной лабы есть СВОЙ ряд (не унаследовано от общего) — см.
 * sync.service.ts getEquipmentNotifySettings. */
export interface EquipmentNotifySettings {
  lab_id: number;
  configured: boolean;
  enabled: boolean;
  days: number[];
  recipients: string;
}

/** Запись журнала калибровок оборудования. method_id — чьи calibration_attributes
 * применялись (оборудование может быть «Основное» сразу для нескольких методов).
 * amb_temp/amb_pres/amb_moist — универсальные системные поля калибровки (см.
 * AGENTS.md, «Правило: системные атрибуты» — тот же принцип, что у requests.amb_*
 * обычных результатов). values — значения calibration_attributes ВЫБРАННОГО метода. */
export interface EquipmentCalibration {
  id: number;
  equipment_id: number;
  method_id: number;
  calibrated_at: string;
  amb_temp: string;
  amb_pres: string;
  amb_moist: string;
  values: Record<string, unknown>;
  result: string;
  file_url: string;
  created_by: string;
  created_at: string;
}

/** Связь оборудование↔метод — роль на каждой связи отдельно (одно и то же
 * оборудование может быть основным для одного метода и вспомогательным для другого). */
export interface EquipmentMethodLink {
  method_id: number;
  role: 'main' | 'auxiliary';
}

/** Одна строка ВСЕЙ таблицы method_equipment (GET /method-equipment, 2026-08-28, WP1) —
 * в отличие от EquipmentMethodLink (уже привязан к одному equipment_id через URL), здесь
 * equipment_id — часть самой записи: нужно узнать все единицы оборудования КОНКРЕТНОГО
 * метода, а не наоборот. */
export interface MethodEquipmentLink {
  method_id: number;
  equipment_id: number;
  role: 'main' | 'auxiliary';
}

/** Атрибут «Параметры калибровки» метода (конфигуратор, 2026-08-26) — заполняется
 * испытателем при калибровке; проще MethodAttribute — без fill_method/level/
 * formula/aggregation (значение калибровки всегда вводится вручную один раз за
 * запись журнала, расчётов/агрегации нет). */
export interface CalibrationAttribute {
  id: string;
  name: string;
  data_type: AttributeDataType;
}

/** Привязка оборудование↔оборудование (2026-08-26) — физическое прикрепление
 * вспомогательного прибора к основному, независимо от EquipmentMethodLink (тот
 * решает видимость блока калибровки для метода; это — только группировку/
 * отображение в общем списке). many-to-many — один вспомогательный прибор может
 * быть привязан к нескольким основным. */
export interface EquipmentLink {
  main_equipment_id: number;
  auxiliary_equipment_id: number;
}

/** Файл документации на оборудование (не сертификат/акт поверки — те отдельными
 * полями Equipment). */
export interface EquipmentDocument {
  id: number;
  file_name: string;
  file_url: string;
  file_size: number;
  created_at: string;
}

/** Сотрудник лаборатории. */
export interface LabMember {
  lab_id: number;
  email: string;
  role: string;
}

/** Конфигурация метода (formulas/classification/chart_configs/input_parameters/
 * presentation/operator_form). */
export interface MethodConfig {
  formulas: Array<Record<string, unknown>>;
  classification: ClassificationRule[];
  chart_configs: ChartConfig[];
  input_parameters: MethodAttribute[];
  presentation: MethodPresentation;
  operator_form: MethodOperatorForm;
  /** «Параметры калибровки» (2026-08-26) — см. CalibrationAttribute. */
  calibration_attributes: CalibrationAttribute[];
  calibration_operator_form: MethodOperatorForm;
  /** Инструкция ИИ по составлению отчёта по испытанию (2026-10-16). */
  report_instruction: string;
}

/** Протокол / выписка / краткий вид заявки — HTML+DOCX, вид задаёт kind
 * (см. PresentationKind), передаваемый в LimsSyncService.getProtocol(). */
export interface ProtocolResponse {
  html: string;
  docx_base64: string;
  generated_at: string;
}

