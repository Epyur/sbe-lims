import { FileSystemAdapter, ItemView, Menu, Modal, Notice, WorkspaceLeaf } from 'obsidian';
import type { App } from 'obsidian';
import type SbeLimsPlugin from '../main';
import type {
  AttributeAggregation,
  AttributeDataType,
  AttributeFillMethod,
  AttributeLevel,
  AuditLogEntry,
  CalibrationAttribute,
  ChartConfig,
  ClassificationRule,
  ComparisonOperator,
  DocumentBlock,
  Equipment,
  EquipmentLink,
  EquipmentMethodLink,
  Inventor,
  Lab,
  LabGroup,
  LabMember,
  LabObject,
  LabProject,
  LimsRequest,
  MeasurementResult,
  MethodAttribute,
  MethodConfig,
  MethodOperatorForm,
  Operand,
  OperatorFormField,
  OperatorFormGroup,
  OperatorFormVisibility,
  PresentationKind,
  TelegramInheritedRule,
  TelegramNotifyLogEntry,
  TelegramRule,
  TimeseriesSeriesConfig,
} from '../types/lims';
import { OPERATOR_FORM_SYSTEM_FIELDS, renderBlockEditor, SYSTEM_PLACEHOLDERS } from './block-editor';
import { toggleSubSupPalette } from './subsup';
import { renderHelpButton } from '../../../sbe-core/src/ui/help-modal';
import { LIMS_HELP } from './help';
import { errorMessage } from '../../../sbe-core/src/utils/errors';
import { downloadBase64File } from '../../../sbe-core/src/utils/download';
import { sortRequestsByPriority, sortRequestsForList } from '../../../sbe-core/src/utils/request-sort';
import type { RequestListMode, RequestSortKey } from '../../../sbe-core/src/utils/request-sort';
import { sanitizeAttributesWithRename } from '../services/llm-assist.service';
import type { ExistingAttributeSummary } from '../services/llm-assist.service';
import { extractStandardText } from '../services/rtf-to-text';
import { mobileQrDataUrl, renderMobileQr } from '../utils/mobile-link';

export const SBE_LIMS_VIEW_TYPE = 'sbe-lims-view';

const STATUS_LABELS: Record<string, string> = {
  new: '🟢 Новая',
  received: '📦 Образцы получены',
  processing: '🟡 В работе',
  completed: '✅ Завершена',
};

/** Префикс legacy-номера трекера почты (LIMS_LPI); requests.external_id хранит
 * только числовую часть — префикс восстанавливается для отображения. */
const EXTERNAL_ID_PREFIX = 'LPIZAYAVKINAPRO-';

/** Экранирование для вставки текста в самодельный HTML печатной QR-этикетки (см. printEquipmentQrLabel). */
function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Роли lab_members — общий список опций для формы добавления И для inline-
 * редактирования роли (2026-08-24, по запросу пользователя: раньше смену роли
 * можно было сделать только через удаление/повторное добавление сотрудника). */
const LAB_MEMBER_ROLE_LABELS: Array<[string, string]> = [
  ['lab_operator', 'Испытатель (lab_operator)'],
  ['lab_admin', 'Администратор лабы (lab_admin)'],
  ['lab_auditor', 'Аудитор, только чтение (lab_auditor)'],
];

/** Знаки сравнения для условий правила классификации (2026-08-22). */
const COMPARISON_OPERATOR_OPTIONS: Array<[ComparisonOperator, string]> = [
  ['<', 'меньше'], ['<=', 'меньше или равно'], ['>', 'больше'], ['>=', 'больше или равно'],
  ['==', 'точно равно'], ['!=', 'точно не равно'],
];

/** Стандартные варианты вывода для правил "сравнение с целевым показателем"
 * (Operand kind="target_indicator") — 2026-08-23, по запросу пользователя:
 * результат ветки правила классификации был жёстко ограничен списком
 * показателей метода (determinableIndicators), что не давало написать вывод о
 * соответствии. Предлагаются как быстрая вставка в select рядом со свободным
 * текстовым полем (см. renderBranchRows) — не единственный допустимый вариант. */
const COMPLIANCE_VERDICTS = ['Соответствует', 'Не соответствует', 'Не оценивается'];

/** Полный номер заявки (2026-08-24, по прямому запросу пользователя — везде
 * должен фигурировать полный номер, "с кодом проекта, лаборатории, метода",
 * не сокращённый вид). `customer_number` ({projectCode}-{NNN}/{yyyy}-{labCode}-
 * {methodCode}) — единственная форма со ВСЕМИ тремя кодами; `lab_number` не
 * содержит код проекта. Короткий seq/year и #id — только fallback для ещё не
 * пронумерованной сервером заявки. Модульная функция (не метод LimsView) —
 * нужна и в ProtocolHtmlModal, отдельном классе этого файла. */
function fullRequestNumber(req: LimsRequest): string {
  return req.customer_number || req.lab_number
    || (req.number_seq > 0 ? `${req.number_seq}/${req.number_year}` : `#${req.id}`);
}

/** Номер заявки + external_id в скобках, если он есть (2026-08-29, прямой
 * запрос пользователя — быстро сверять заявку с историческим номером письма
 * LPITrack в карточках/списках, не открывая деталь). Пусто у заявок, никогда
 * не приходивших по почте (заведены вручную) — тогда просто номер, без скобок. */
function requestNumberLabel(req: LimsRequest): string {
  const num = req.lab_number || fullRequestNumber(req);
  return req.external_id ? `${num} (${req.external_id})` : num;
}

/** Kanban-доска «Очередь лаборатории»: заявка в колонке "Завершённые" видна
 * ровно 10 РАБОЧИХ дней (Пн–Пт) от completed_at, затем пропадает из канбана
 * (сама заявка/статус не трогается — она всё ещё видна на плоской странице
 * «Результаты»). Пустой completed_at — завершена до этой миграции, данных для
 * отсчёта нет, показываем всегда. Календаря праздников в проекте нигде нет —
 * не изобретаем, считаем только по дням недели. */
function withinCompletedWindow(completedAtIso: string, now: Date = new Date()): boolean {
  if (!completedAtIso) return true;
  const start = new Date(completedAtIso);
  if (Number.isNaN(start.getTime())) return true;
  const cursor = new Date(start);
  cursor.setHours(0, 0, 0, 0);
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  let elapsed = 0;
  while (cursor.getTime() < today.getTime()) {
    cursor.setDate(cursor.getDate() + 1);
    const dow = cursor.getDay();
    if (dow !== 0 && dow !== 6) elapsed++;
    if (elapsed >= 10) return false;
  }
  return true;
}

/** Значение из текстового поля операнда «значение» — число, если строка целиком
 * читается как число, иначе как есть (текст/«Да»-«Нет»/показатель). */
function parseConditionLiteral(raw: string): string | number {
  const trimmed = raw.trim();
  if (trimmed !== '' && !Number.isNaN(Number(trimmed))) return Number(trimmed);
  return raw;
}

/** "YYYY-MM-DD" по локальной дате устройства (2026-08-28, WP3c) — тот же
 * принцип, что todayLocalDateString в sbe-lims-mobile (WP3b): маленькое
 * дублирование между клиентами, не общий пакет. Суффикс Desktop — избегает
 * путаницы с одноимённым мобильным хелпером при чтении кода бок о бок. */
function todayLocalDateStringDesktop(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Сравнение для OperatorFormField.visibility.conditions (2026-08-28, WP3c) —
 * НЕ переиспользует DSL/классификацию (те выполняются только на сервере, Go);
 * тут нужна живая клиентская проверка при каждом изменении формы правки серии. */
function compareFieldCondition(actual: unknown, operator: ComparisonOperator, expected: string): boolean {
  if (operator === '==') return String(actual ?? '') === expected;
  if (operator === '!=') return String(actual ?? '') !== expected;
  const a = Number(actual);
  const b = Number(expected);
  if (Number.isNaN(a) || Number.isNaN(b)) return false;
  if (operator === '<') return a < b;
  if (operator === '<=') return a <= b;
  if (operator === '>') return a > b;
  return a >= b; // '>='
}

/** Пересчитывает видимость всех полей формы правки серии с visibility
 * (2026-08-28, WP3c) — скрывает/показывает через CSS display, DOM/введённое
 * значение НЕ уничтожается. */
function updateFieldVisibilityDesktop(form: HTMLElement, fields: OperatorFormField[], values: Record<string, unknown>): void {
  for (const field of fields) {
    if (!field.visibility) continue;
    const row = form.querySelector<HTMLElement>(`[data-attribute-id="${CSS.escape(field.attribute_id)}"]`);
    if (!row) continue;
    const { logic, conditions } = field.visibility;
    if (conditions.length === 0) { row.style.display = ''; continue; }
    const results = conditions.map(c => compareFieldCondition(values[c.field], c.operator, c.value));
    const visible = logic === 'and' ? results.every(Boolean) : results.some(Boolean);
    row.style.display = visible ? '' : 'none';
  }
}

/** Ключи разделов дерева навигации (фасад; наполнение подключается позже). */
type NavKey =
  | 'requests'
  | 'queue'
  | 'methods'
  | 'objects'
  | 'results'
  | 'inventors'
  | 'equipment'
  | 'lab-members'
  | 'telegram'
  | 'settings';

interface NavItem {
  key: NavKey;
  label: string;
  sub: string;
}

interface NavGroup {
  id: string;
  icon: string;
  label: string;
  items: NavItem[];
  /** Раздел виден только app-admin/superadmin (например, «Уведомления»). */
  adminOnly?: boolean;
}

/** Группы дерева навигации (по мокапу tn-center, адаптировано под данные lab-service). */
const NAV_GROUPS: NavGroup[] = [
  {
    id: 'req',
    icon: '📋',
    label: 'Заявки',
    items: [
      // «Очередь лаборатории» — вкладка по умолчанию, выше «Все заявки»
      // (2026-09-29, прямой запрос пользователя): именно с ней начинается
      // рабочий день лаборатории, «Все заявки» — второй по частоте раздел.
      { key: 'queue', label: 'Очередь лаборатории', sub: 'Заявки, ещё не взятые в работу' },
      { key: 'requests', label: 'Все заявки', sub: 'Доступные вам заявки' },
    ],
  },
  {
    id: 'lab',
    icon: '🧪',
    label: 'Лаборатория',
    items: [
      { key: 'methods', label: 'Методы', sub: 'Каталог методов испытаний' },
      { key: 'objects', label: 'Объекты', sub: 'Объекты исследования' },
      { key: 'results', label: 'Результаты и протоколы', sub: 'Завершённые заявки' },
      { key: 'inventors', label: 'Испытатели', sub: 'Справочник' },
      { key: 'equipment', label: 'Оборудование', sub: 'Справочник' },
      { key: 'lab-members', label: 'Сотрудники', sub: 'Состав и права лаборатории' },
    ],
  },
  {
    id: 'notify',
    icon: '📨',
    label: 'Уведомления',
    adminOnly: true,
    items: [
      { key: 'telegram', label: 'Telegram', sub: 'Правила уведомлений по проектам' },
    ],
  },
];

const PAGE_META: Record<NavKey, { title: string; sub: string }> = {
  requests: { title: 'Все заявки', sub: 'Доступные вам заявки' },
  queue: { title: 'Очередь лаборатории', sub: 'Заявки, ещё не взятые в работу' },
  methods: { title: 'Методы', sub: 'Каталог методов испытаний' },
  objects: { title: 'Объекты', sub: 'Объекты исследования' },
  results: { title: 'Результаты и протоколы', sub: 'Завершённые заявки' },
  inventors: { title: 'Испытатели', sub: 'Справочник' },
  equipment: { title: 'Оборудование', sub: 'Справочник' },
  'lab-members': { title: 'Сотрудники', sub: 'Состав и права лаборатории' },
  telegram: { title: 'Telegram', sub: 'Правила уведомлений по проектам' },
  settings: { title: 'Настройки', sub: 'Лаборатории и их администраторы' },
};

/** Типы атрибутов, которых НЕ должно быть среди полей формы испытателя.
 * Такие поля заполняются не руками: «Лог наблюдений» пишут кнопки таймера,
 * а «Временной ряд» приходит от прибора как массив точек для графика. Ни у
 * одного типа нет текстовой ветки рендера, поэтому обычный input показал бы
 * «[object Object]», а сохранение заменило бы структурированное значение
 * строкой. Тот же принцип действует для колонок динамических таблиц и пикера
 * плейсхолдеров, где эти типы тоже не предлагаются.
 *
 * Атрибут, уже стоящий в форме у существующего метода, из списка НЕ исчезает
 * (см. renderOperatorFormRows) — иначе выпадающий список молча показывал бы
 * чужое значение и менял его при первой же правке соседнего поля. */
function isNonFormAttributeType(dataType: AttributeDataType): boolean {
  return dataType === 'event_log' || dataType === 'timeseries';
}

/** Держит поля одной группы формы испытателя подряд (2026-09-11): порядок
 * списка полей и есть порядок рендера, а блок группы рисуется на месте её
 * первого поля — разорванная группа выглядела бы двумя блоками с одним
 * заголовком. Поле переставляется сразу за последним полем своей группы; у
 * поля, которому группу сняли, позиция не меняется. */
function moveFieldToItsGroup(fields: OperatorFormField[], idx: number): void {
  const field = fields[idx];
  if (!field.group_id) return;
  const lastIdx = fields.reduce((acc, f, i) => (i !== idx && f.group_id === field.group_id ? i : acc), -1);
  if (lastIdx < 0) return;
  fields.splice(idx, 1);
  fields.splice(lastIdx > idx ? lastIdx : lastIdx + 1, 0, field);
}

/** Проекты в порядке дерева (родитель → его дети по алфавиту) для списка
 * раздела «Telegram». Проект с отсутствующим родителем в списке не теряется —
 * уходит в конец. */
function orderedProjectList(projects: LabProject[]): LabProject[] {
  const byParent = new Map<number, LabProject[]>();
  for (const p of projects) {
    const key = p.parent_id || 0;
    const arr = byParent.get(key);
    if (arr) arr.push(p);
    else byParent.set(key, [p]);
  }
  const order = (a: LabProject, b: LabProject): number =>
    (a.name || a.code).localeCompare(b.name || b.code, 'ru');
  const out: LabProject[] = [];
  const walk = (parent: number): void => {
    for (const p of (byParent.get(parent) || []).slice().sort(order)) {
      out.push(p);
      walk(p.id);
    }
  };
  walk(0);
  for (const p of projects) {
    if (!out.includes(p)) out.push(p);
  }
  return out;
}

export class LimsView extends ItemView {
  plugin: SbeLimsPlugin;

  private rootEl!: HTMLElement;
  private navEl!: HTMLElement;
  private contentBoxEl!: HTMLElement;
  private pageTitleEl!: HTMLElement;
  private pageSubEl!: HTMLElement;
  private crumbEl!: HTMLElement;
  private labBarEl!: HTMLElement;
  private labSwitchEl!: HTMLSelectElement;
  private settingsBtnEl!: HTMLElement;

  private key: NavKey = 'queue';
  private labId: number | null = null;
  // Открытая модалка протокола (2026-08-23) — раньше showHtmlModal вставляла
  // обычный div прямо в bodyEl без какого-либо singleton-контроля: клик на
  // "Краткий вид"/"Выписка"/"Полный протокол" несколько раз (в т.ч. по разным
  // кнопкам подряд) плодил накладывающиеся друг на друга div'ы ("плодятся много
  // экземпляров вывода", жалоба пользователя) — ни ESC, ни клик по фону их не
  // закрывали, т.к. это не настоящий Modal. Теперь настоящий Modal с закрытием
  // предыдущего перед открытием нового.
  private openProtocolModal: ProtocolHtmlModal | null = null;
  private collapsed = false;
  private labs: Lab[] = [];
  /** Кэш объектов/проектов/групп — только для отображения деталей заявки
   * (как у заявителя в sbe-requests), не для редактирования. */
  private objects: LabObject[] = [];
  private projects: LabProject[] = [];
  private groups: LabGroup[] = [];
  private myRole = '';
  private myEmail = '';
  private currentRequestsFilter?: (r: LimsRequest) => boolean;
  /** Порядок списка, заданный страницей, а не панелью фильтров: «Результаты и
   * протоколы» — перечень уже завершённых заявок, и показывать его надо в
   * порядке завершения (2026-09-17). Панель фильтров, если в ней выбран статус,
   * этот порядок перебивает. */
  private currentRequestsMode: RequestListMode = 'all';
  // ---- Панель фильтров списка заявок (2026-09-04, по образцу sbe-requests
  // requests-view.ts) — отдельные поля по категориям (дата/метод/название
  // объекта/идентификатор/партия/заказчик), комбинируются по И МЕЖДУ СОБОЙ и с
  // caller-предиктом currentRequestsFilter (см. filteredRequestsList). Каждый
  // фильтр активен, только если не пуст. filterTimeout — общий дебаунс-таймер
  // для текстовых полей панели.
  private filterDateFrom = '';
  private filterDateTo = '';
  /** null — фильтр по методу выключен. */
  private filterMethodId: number | null = null;
  private filterObjectName = '';
  private filterIdentifier = '';
  private filterBatch = '';
  private filterOwnerEmail = '';
  /** 'all' | 'active' (new/processing) | 'completed' — 2026-09-04, прямой запрос
   * пользователя. */
  private filterStatus: 'all' | 'active' | 'completed' = 'all';
  /** Важность: '' — фильтр выключен, иначе normal | critical | blocker
   * (2026-09-21, прямой запрос пользователя; такой же фильтр в sbe-requests и
   * в веб-портале). Доски «Очередь лаборатории» не касается — там важность
   * показана цветом номера карточки. */
  private filterPriority = '';
  private filterTimeout: number | null = null;
  /** Kanban-доска «Очередь лаборатории»: заявка, которую в данный момент тащат
   * (см. renderQueueBoard) — module-scope не подходит, т.к. вьюх может быть
   * несколько, а обработчики drop читают именно СВОЙ инстанс. */
  private draggedCard: LimsRequest | null = null;

  private bodyEl!: HTMLElement;

  /** id оборудования, чьи карточки должны оставаться раскрытыми после перестройки
   * списка (renderEquipment) — иначе прикрепление/удаление сворачивает всё и
   * пользователь теряет из виду карточку, с которой только что работал. */
  private openEquipmentIds = new Set<number>();

  constructor(leaf: WorkspaceLeaf, plugin: SbeLimsPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType(): string {
    return SBE_LIMS_VIEW_TYPE;
  }

  getDisplayText(): string {
    return 'LogicLAB.ЛИМС';
  }

  getIcon(): string {
    return 'flask-conical';
  }

  async onOpen(): Promise<void> {
    const container = this.contentEl;
    container.addClass('tn-lims-container');
    this.rootEl = container.createDiv({ cls: 'tn-lims-app' });

    this.buildShell();
    await this.initShell();
  }

  refresh(): void {
    void this.renderPage();
  }

  // ---- Каркас ----

  private buildShell(): void {
    // шапка
    const topbar = this.rootEl.createDiv({ cls: 'tn-lims-topbar' });
    topbar.createDiv({ cls: 'tn-lims-module-title', text: 'LogicLAB.ЛИМС' });
    this.crumbEl = topbar.createDiv({ cls: 'tn-lims-crumb' });
    const spacer = topbar.createDiv({ cls: 'tn-lims-spacer' });
    spacer.empty();

    // главная область: сайдбар + контент
    const main = this.rootEl.createDiv({ cls: 'tn-lims-main' });

    const sidebar = main.createDiv({ cls: 'tn-lims-sidebar' });

    // сворачивание
    const collapseBtn = sidebar.createDiv({ cls: 'tn-lims-collapse' });
    collapseBtn.createSpan({ text: '▧' });
    this.collapseLabel = collapseBtn.createSpan({ cls: 'tn-lims-collapse-lbl', text: 'Свернуть' });
    collapseBtn.addEventListener('click', () => this.toggleCollapse());

    // переключатель лабораторий
    this.labBarEl = sidebar.createDiv({ cls: 'tn-lims-labbar' });
    this.labBarEl.createDiv({ cls: 'tn-lims-nav-label', text: 'ЛАБОРАТОРИЯ' });
    this.labSwitchEl = this.labBarEl.createEl('select', { cls: 'tn-lims-lab-select' });
    this.labSwitchEl.addEventListener('change', () => {
      this.labId = Number(this.labSwitchEl.value) || null;
      void this.renderPage();
    });

    // дерево навигации
    this.navEl = sidebar.createDiv({ cls: 'tn-lims-nav' });
    this.buildNav();

    // синхронизация — оперативное обновление лабораторий/методов/текущей страницы
    const syncBtn = sidebar.createDiv({ cls: 'tn-lims-collapse' });
    syncBtn.createSpan({ text: '🔄' });
    syncBtn.createSpan({ cls: 'tn-lims-collapse-lbl', text: 'Синхронизация' });
    syncBtn.addEventListener('click', () => { void this.syncAndRender(); });

    // «Настройки» — внизу сайдбара (flex:1 у navEl прижимает этот блок к низу),
    // отдельно от дерева: лаборатории/администраторы — не раздел работы с заявками.
    // Видна admin+ (лабы — только superadmin, назначение админов — admin+, обе
    // ветки гейтятся внутри renderSettings/renderSettingsLabRow).
    this.settingsBtnEl = sidebar.createDiv({ cls: 'tn-lims-collapse' });
    this.settingsBtnEl.createSpan({ text: '⚙' });
    this.settingsBtnEl.createSpan({ cls: 'tn-lims-collapse-lbl', text: 'Настройки' });
    this.settingsBtnEl.addEventListener('click', () => {
      this.key = 'settings';
      this.syncNavActive();
      void this.renderPage();
    });

    // «Справка» — последним пунктом сайдбара, общее окно sbe-core (2026-09-17,
    // как в Фотобанке, Письмах и Документах). Раньше (WP9, 2026-08-29) кнопка
    // создавала заметку в вольте — та отставала от версии плагина и у каждого
    // была своя.
    renderHelpButton({
      container: sidebar,
      app: this.app,
      cls: 'tn-lims-collapse',
      labelCls: 'tn-lims-collapse-lbl',
      help: LIMS_HELP,
    });

    const content = main.createDiv({ cls: 'tn-lims-content' });
    this.pageTitleEl = content.createEl('h1', { cls: 'tn-lims-page-title' });
    this.pageSubEl = content.createDiv({ cls: 'tn-lims-page-sub' });
    this.contentBoxEl = content.createDiv({ cls: 'tn-lims-view' });
    this.bodyEl = this.contentBoxEl.createDiv();
  }

  private collapseLabel!: HTMLElement;

  private buildNav(): void {
    this.navEl.empty();
    for (const group of NAV_GROUPS) {
      if (group.adminOnly && !this.canAdmin) continue;
      const grpBtn = this.navEl.createEl('button', { cls: 'tn-lims-grp' });
      grpBtn.createSpan({ cls: 'tn-lims-grp-ico', text: group.icon });
      grpBtn.createSpan({ cls: 'tn-lims-grp-lbl', text: group.label });
      grpBtn.createSpan({ cls: 'tn-lims-grp-chev', text: '▶' });
      grpBtn.addEventListener('click', () => {
        grpBtn.classList.toggle('open');
        grpBtn.classList.toggle('active');
        this.syncOpenGroups();
      });

      const submenu = this.navEl.createDiv({ cls: 'tn-lims-submenu' });
      for (const item of group.items) {
        const a = submenu.createEl('a', { cls: 'tn-lims-nav-item', attr: { href: '#' } });
        a.createSpan({ cls: 'tn-lims-nav-lbl', text: item.label });
        a.dataset.key = item.key;
        a.addEventListener('click', (ev) => {
          ev.preventDefault();
          this.key = item.key;
          this.syncNavActive();
          void this.renderPage();
        });
      }
    }

    const firstGroup = this.navEl.querySelector('.tn-lims-grp');
    if (firstGroup) {
      firstGroup.classList.add('open', 'active');
    }
    this.syncNavActive();
  }

  private syncOpenGroups(): void {
    // актуальное состояние расставала классов ведёт buildNav по кликам; здесь оставляем
    // группы открытыми, чтобы подменю было видно (фасад).
  }


  private toggleCollapse(): void {
    this.collapsed = !this.collapsed;
    this.rootEl.classList.toggle('collapsed', this.collapsed);
    if (this.collapseLabel) {
      this.collapseLabel.setText(this.collapsed ? 'Развернуть' : 'Свернуть');
    }
  }

  private syncNavActive(): void {
    this.navEl.querySelectorAll('.tn-lims-nav-item').forEach((el) => {
      const navEl = el as HTMLElement;
      navEl.classList.toggle('active', navEl.dataset.key === this.key);
    });
  }

  // ---- Инициализация ----

  private async initShell(): Promise<void> {
    try {
      const perm = await this.plugin.syncService.getMyPermission();
      this.myRole = perm.role;
      this.myEmail = perm.email;
      const [labs, objects, projects, groups] = await Promise.all([
        this.plugin.syncService.listLabs(),
        this.plugin.syncService.listObjects(),
        this.plugin.syncService.listProjects(),
        this.plugin.syncService.listGroups(),
      ]);
      this.labs = labs;
      this.objects = objects;
      this.projects = projects;
      this.groups = groups;
      // Подписи методов (#id вместо названия, если кэш пуст) — грузим здесь,
      // при открытии вида. Раньше это делалось один раз в onload плагина: если
      // тот запрос не прошёл (ЦУП ещё не отдал токен, таймаут), кэш оставался
      // пустым до ручной «Синхронизации», и на доске было «#1», «#2».
      await this.plugin.refreshMethods();
    } catch (e: unknown) {
      this.myRole = '';
      this.myEmail = '';
      this.labs = [];
      this.objects = [];
      this.projects = [];
      this.groups = [];
    }

    this.refreshLabSwitcher();
    if (this.labSwitchEl.options.length > 0) {
      this.labId = this.labs[0].id;
      this.labSwitchEl.value = String(this.labId);
    }
    this.settingsBtnEl.style.display = (await this.canOpenSettings()) ? '' : 'none';

    // Роль известна — пересобираем дерево: разделы с adminOnly («Уведомления»)
    // появляются только у администратора (первый buildNav шёл до загрузки роли).
    this.buildNav();
    this.syncNavActive();
    await this.renderPage();
  }

  /** Пересобирает select лабораторий; скрыт при 0/1 (нечего переключать). */
  private refreshLabSwitcher(): void {
    this.labBarEl.style.display = this.labs.length <= 1 ? 'none' : '';
    this.labSwitchEl.empty();
    for (const lab of this.labs) {
      this.labSwitchEl.createEl('option', { value: String(lab.id), text: lab.name || lab.code });
    }
  }

  /** Оперативное обновление: роль, лаборатории, кэш методов и текущая страница — с сервера. */
  async syncAndRender(): Promise<void> {
    try {
      const perm = await this.plugin.syncService.getMyPermission();
      this.myRole = perm.role;
      this.myEmail = perm.email;
      const [labs, objects, projects, groups] = await Promise.all([
        this.plugin.syncService.listLabs(),
        this.plugin.syncService.listObjects(),
        this.plugin.syncService.listProjects(),
        this.plugin.syncService.listGroups(),
      ]);
      this.labs = labs;
      this.objects = objects;
      this.projects = projects;
      this.groups = groups;
      await this.plugin.refreshMethods();
      this.refreshLabSwitcher();
      if (this.labId !== null && this.labSwitchEl.querySelector(`option[value="${this.labId}"]`)) {
        this.labSwitchEl.value = String(this.labId);
      } else if (this.labSwitchEl.options.length > 0) {
        this.labId = this.labs[0].id;
        this.labSwitchEl.value = String(this.labId);
      } else {
        this.labId = null;
      }
      this.settingsBtnEl.style.display = (await this.canOpenSettings()) ? '' : 'none';
      this.buildNav();
      this.syncNavActive();
      await this.renderPage();
    } catch (e: unknown) {
      new Notice(`ЛИМС: синхронизация не выполнена — ${errorMessage(e)}`);
      this.syncNavActive();
      await this.renderPage();
    }
  }

  /** «Настройки»: лаборатории (создание — только superadmin; правка — admin+ или
   * lab_admin именно этой лабы, 2026-09-04) + назначение администраторов
   * лабораторий (lab_members role=lab_admin — admin+, только для внутренних лаб,
   * у внешних lab_members не бывает по определению). */
  private async renderSettings(): Promise<void> {
    this.bodyEl.createDiv({ cls: 'tn-lims-meta', text: 'Загрузка…' });
    // Admin+ либо lab_admin хотя бы одной лабы (2026-09-04, делегированные
    // полномочия) — см. canOpenSettings.
    if (!(await this.canOpenSettings())) {
      this.bodyEl.empty();
      this.bodyEl.createDiv({ cls: 'tn-lims-meta tn-lims-p24' }).setText('Раздел доступен администраторам.');
      return;
    }
    try {
      // handleListLabMembers без ?lab_id требует глобальную роль admin+ (см.
      // lab-service lims_refs.go) — lab_admin без app-роли собираем ростер по
      // каждой лабе отдельно (fetchLabRoster сам резолвит внешнюю через
      // parent_lab_id и гасит 403 для лаб, где текущий пользователь не состоит).
      const members = this.canAdmin
        ? await this.plugin.syncService.listLabMembers()
        : (await Promise.all(this.labs.map(lab => this.fetchLabRoster(lab.id)))).flat();
      this.bodyEl.empty();
      this.bodyEl.createEl('h3', { text: 'Лаборатории' });
      for (const lab of this.labs) {
        this.renderSettingsLabRow(lab, members.filter(m => m.lab_id === lab.id));
      }
      if (this.myRole === 'superadmin') {
        const addBtn = this.bodyEl.createEl('button', { text: '➕ Новая лаборатория', cls: 'tn-btn tn-btn-ghost' });
        addBtn.addEventListener('click', () => {
          const existing = this.bodyEl.querySelector('.tn-lims-lab-form');
          if (existing) { existing.remove(); return; }
          this.renderLabForm(null, this.bodyEl);
        });
      }
      // Общие (lab_id=0) настройки — только app-admin+ (2026-09-04: как в
      // handleSetEquipmentNotifySettings — общий/дефолтный конфиг не принадлежит
      // никакой конкретной лабе, lab_admin ЛЮБОЙ лабы его менять не может). Настройки
      // конкретной лабы — внутри её карточки, см. renderSettingsLabRow.
      if (this.canAdmin) {
        this.bodyEl.createEl('h3', { text: 'Уведомления о сроке поверки — общие настройки' });
        this.bodyEl.createDiv({ cls: 'tn-lims-meta tn-lims-mb8' }).setText(
          '(по умолчанию — для оборудования и лабораторий без своих настроек)',
        );
        const notifyDiv = this.bodyEl.createDiv({ cls: 'tn-lims-meta', text: 'Загрузка…' });
        await this.renderEquipmentNotifySettings(notifyDiv, 0);
      }
    } catch (e: unknown) {
      this.bodyEl.empty();
      this.bodyEl.createDiv({ cls: 'tn-lims-error' }).setText(`Ошибка: ${errorMessage(e)}`);
    }
  }

  /** Оповещения о приближении «Действует до» акта поверки оборудования (2026-09-03,
   * перенесено 2026-09-04 из Obsidian PluginSettingTab в фасадную «Настройки», затем
   * в тот же день сделано per-lab — см. AGENTS.md и lab-service equipment_notify.go):
   * labId=0 — общий/дефолтный ряд (вызывается из renderSettings, гейт canAdmin);
   * labId>0 — настройки конкретной лабы (вызывается из renderSettingsLabRow, гейт
   * canAdmin || lab_admin именно этой лабы). Для labId>0, если своих настроек ещё
   * нет (configured=false), сервер отдаёт общий ряд как предзаполнение — показываем
   * это явно и даём кнопку вернуться к общим после того, как свои уже заданы. */
  private async renderEquipmentNotifySettings(container: HTMLElement, labId: number): Promise<void> {
    try {
      const settings = await this.plugin.syncService.getEquipmentNotifySettings(labId);
      let enabled = settings.enabled;
      let days = settings.days.join(',');
      let recipients = settings.recipients;
      container.empty();

      if (labId > 0) {
        container.createDiv({ cls: 'tn-lims-meta tn-lims-mb8' }).setText(
          settings.configured ? 'Свои настройки для этой лаборатории.' : 'Используются общие настройки (по умолчанию).',
        );
      }

      const enabledRow = container.createDiv({ cls: 'tn-lims-flex' });
      const enabledCheckbox = enabledRow.createEl('input', { attr: { type: 'checkbox' } });
      enabledCheckbox.checked = enabled;
      enabledCheckbox.addEventListener('change', () => { enabled = enabledCheckbox.checked; });
      enabledRow.createSpan({ text: 'Включить оповещения — письмо получателям, когда до «Действует до» акта поверки остаётся заданное число дней' });

      const daysInput = container.createEl('input', {
        attr: { type: 'text', placeholder: 'За сколько дней предупреждать, через запятую, например 30,14,7' },
        cls: 'tn-lims-input',
      });
      daysInput.value = days;
      daysInput.addEventListener('input', () => { days = daysInput.value.trim(); });

      const recipientsInput = container.createEl('input', {
        attr: { type: 'text', placeholder: 'Получатели — email через запятую' },
        cls: 'tn-lims-input',
      });
      recipientsInput.value = recipients;
      recipientsInput.addEventListener('input', () => { recipients = recipientsInput.value.trim(); });

      const btnRow = container.createDiv({ cls: 'tn-lims-flex' });
      const saveBtn = btnRow.createEl('button', { text: '💾 Сохранить', cls: 'tn-btn tn-btn-primary' });
      saveBtn.addEventListener('click', async () => {
        const parsedDays = days.split(',').map(d => Number(d.trim())).filter(d => Number.isFinite(d) && d > 0);
        try {
          await this.plugin.syncService.setEquipmentNotifySettings(labId, { enabled, days: parsedDays, recipients });
          new Notice('Настройки сохранены');
          await this.renderEquipmentNotifySettings(container, labId);
        } catch (e: unknown) {
          new Notice(`Ошибка: ${errorMessage(e)}`);
        }
      });
      if (labId > 0 && settings.configured) {
        const resetBtn = btnRow.createEl('button', { text: '↺ Использовать общие', cls: 'tn-btn tn-btn-ghost' });
        resetBtn.addEventListener('click', async () => {
          try {
            await this.plugin.syncService.setEquipmentNotifySettings(labId, { enabled, days: [], recipients: '' }, true);
            new Notice('Возвращено к общим настройкам');
            await this.renderEquipmentNotifySettings(container, labId);
          } catch (e: unknown) {
            new Notice(`Ошибка: ${errorMessage(e)}`);
          }
        });
      }
    } catch (e: unknown) {
      container.empty();
      container.setText(`Не удалось загрузить настройки оповещений: ${errorMessage(e)}`);
    }
  }

  /** Карточка одной лаборатории в «Настройках»: правка (admin+ ИЛИ lab_admin
   * именно этой лабы, 2026-09-04) + список/назначение администраторов (admin+,
   * только для внутренних лаб). */
  private renderSettingsLabRow(lab: Lab, members: LabMember[]): void {
    const card = this.bodyEl.createDiv({ cls: 'tn-lims-method' });
    const head = card.createDiv({ cls: 'tn-lims-flex' });
    const parent = lab.parent_lab_id ? this.labs.find(l => l.id === lab.parent_lab_id) : undefined;
    let title = lab.name || lab.code;
    if (lab.type === 'external') {
      title += parent ? ` (внешняя → ${parent.name || parent.code})` : ' (внешняя, без родителя!)';
    }
    head.createEl('h4', { text: title });
    // Правка полей лабы (2026-09-04, делегированные полномочия): app-admin+ ИЛИ
    // lab_admin ИМЕННО этой лабы (backend handleUpdateLab — requireLabAdminOf(id),
    // не requireAnyLabAdmin — в отличие от «Настроек»/оповещений lab_admin другой
    // лабы сюда не допускается). `members` уже отфильтрован по этой лабе
    // (renderSettings, filter(m => m.lab_id === lab.id)), поэтому myRoleIn(members)
    // корректно резолвит роль именно в ней.
    if (this.canAdmin || this.myRoleIn(members) === 'lab_admin') {
      const editBtn = head.createEl('button', { text: '✎ Изменить', cls: 'tn-btn tn-btn-ghost' });
      editBtn.addEventListener('click', () => {
        const existing = card.querySelector('.tn-lims-lab-form');
        if (existing) { existing.remove(); return; }
        this.renderLabForm(lab, card);
      });

      // Уведомления о сроке поверки для этой лабы (2026-09-04) — тот же гейт, что
      // «✎ Изменить» выше: admin+ либо lab_admin ИМЕННО этой лабы (не любой лабы —
      // в отличие от общих настроек в renderSettings, это конкретно её override, см.
      // requireLabAdminOf в handleSetEquipmentNotifySettings).
      const notifyBtn = head.createEl('button', { text: '🔔 Уведомления о поверке', cls: 'tn-btn tn-btn-ghost' });
      notifyBtn.addEventListener('click', () => {
        const existing = card.querySelector('.tn-lims-equipment-notify');
        if (existing) { existing.remove(); return; }
        const notifyDiv = card.createDiv({ cls: 'tn-lims-meta tn-lims-equipment-notify', text: 'Загрузка…' });
        void this.renderEquipmentNotifySettings(notifyDiv, lab.id);
      });
    }

    if (lab.type !== 'internal') return; // у внешней лабы lab_members не бывает
    const admins = members.filter(m => m.role === 'lab_admin');
    card.createDiv({ cls: 'tn-lims-meta' }).setText(
      admins.length > 0 ? `Администраторы: ${admins.map(a => a.email).join(', ')}` : 'Администраторов пока нет',
    );
    for (const a of admins) {
      const row = card.createDiv({ cls: 'tn-lims-flex' });
      row.createSpan({ text: a.email });
      const rmBtn = row.createEl('button', { text: '✖', cls: 'tn-btn tn-btn-ghost' });
      rmBtn.addEventListener('click', async () => {
        if (!window.confirm(`Убрать «${a.email}» из администраторов «${lab.name || lab.code}»?`)) return;
        try {
          await this.plugin.syncService.removeLabMember(lab.id, a.email);
          new Notice('Администратор убран');
          await this.renderSettings();
        } catch (e: unknown) {
          new Notice(`Ошибка: ${errorMessage(e)}`);
        }
      });
    }
    const addRow = card.createDiv({ cls: 'tn-lims-flex' });
    const emailInp = addRow.createEl('input', {
      attr: { type: 'text', placeholder: 'E-mail нового администратора' },
      cls: 'tn-lims-input',
    });
    const addBtn = addRow.createEl('button', { text: '➕ Назначить администратором', cls: 'tn-btn tn-btn-primary' });
    addBtn.addEventListener('click', async () => {
      if (!emailInp.value.trim()) { new Notice('Укажите e-mail'); return; }
      try {
        await this.plugin.syncService.setLabMember(lab.id, emailInp.value.trim(), 'lab_admin');
        new Notice('Администратор назначен');
        await this.renderSettings();
      } catch (e: unknown) {
        new Notice(`Ошибка: ${errorMessage(e)}`);
      }
    });
  }

  /** Форма создания/правки лаборатории (lab=null — создание), рендерится в
   * переданный container (карточка лабы или общий bodyEl для «новой»). Внешняя не
   * существует самостоятельно — обязана указать родительскую внутреннюю
   * (parentSelect появляется только при выборе «внешняя»). */
  private renderLabForm(lab: Lab | null, container: HTMLElement): void {
    const form = container.createDiv({ cls: 'tn-lims-series-form tn-lims-lab-form' });
    const code = form.createEl('input', { attr: { type: 'text', placeholder: 'Код (уникальный)' }, cls: 'tn-lims-input' });
    code.value = lab?.code || '';
    const name = form.createEl('input', { attr: { type: 'text', placeholder: 'Название' }, cls: 'tn-lims-input' });
    name.value = lab?.name || '';
    const description = form.createEl('input', { attr: { type: 'text', placeholder: 'Описание' }, cls: 'tn-lims-input' });
    description.value = lab?.description || '';
    const typeSelect = form.createEl('select', { cls: 'tn-lims-select' });
    typeSelect.createEl('option', { value: 'internal', text: 'Внутренняя' });
    typeSelect.createEl('option', { value: 'external', text: 'Внешняя (привязывается к внутренней)' });
    typeSelect.value = lab?.type === 'external' ? 'external' : 'internal';
    const internalLabs = this.labs.filter(l => l.type === 'internal' && l.id !== lab?.id);
    const parentSelect = form.createEl('select', { cls: 'tn-lims-select' });
    parentSelect.createEl('option', { value: '', text: '— Родительская внутренняя лаба —' });
    for (const l of internalLabs) parentSelect.createEl('option', { value: String(l.id), text: l.name || l.code });
    if (lab?.parent_lab_id) parentSelect.value = String(lab.parent_lab_id);
    parentSelect.style.display = typeSelect.value === 'external' ? '' : 'none';
    typeSelect.addEventListener('change', () => {
      parentSelect.style.display = typeSelect.value === 'external' ? '' : 'none';
    });
    // Автоотправка письма заказчику при завершении заявки (2026-08-28, WP2) — только
    // при редактировании существующей лабы (при создании всегда false на сервере,
    // включать имеет смысл, когда лаба уже реально работает с заявками).
    let autoSendCheckbox: HTMLInputElement | undefined;
    let serviceEmailInput: HTMLInputElement | undefined;
    if (lab) {
      const autoSendRow = form.createDiv({ cls: 'tn-lims-flex' });
      autoSendCheckbox = autoSendRow.createEl('input', { attr: { type: 'checkbox' } });
      autoSendCheckbox.checked = lab.auto_send_email;
      autoSendRow.createSpan({ text: 'Автоматически отправлять письмо заказчику при завершении заявки' });

      // Адрес служебных писем (2026-08-29, живая жалоба — письмо в трекер ушло не на
      // тот адрес): ручное указание per-лаба, приоритетнее общей настройки почты
      // (LAB_LPITRACK_EMAIL на сервере) — дубль заявки в LPITrack при завершении и
      // уведомление о взятии в работу. Адрес заказчика этого поля НЕ касается — берётся
      // из свойств самой заявки (owner_email).
      serviceEmailInput = form.createEl('input', {
        attr: { type: 'text', placeholder: 'Адрес служебных писем (LPITrack) — пусто = из настроек сервера' },
        cls: 'tn-lims-input',
      });
      serviceEmailInput.value = lab.service_email || '';
    }
    const saveBtn = form.createEl('button', { text: lab ? '💾 Сохранить' : '➕ Создать', cls: 'tn-btn tn-btn-primary' });
    const cancelBtn = form.createEl('button', { text: '✖ Отмена', cls: 'tn-btn tn-btn-ghost' });
    cancelBtn.addEventListener('click', () => form.remove());
    saveBtn.addEventListener('click', async () => {
      if (!code.value.trim() || !name.value.trim()) { new Notice('Укажите код и название'); return; }
      if (typeSelect.value === 'external' && !parentSelect.value) {
        new Notice('Внешняя лаборатория обязана быть привязана к внутренней');
        return;
      }
      try {
        if (lab) {
          await this.plugin.syncService.updateLab(lab.id, {
            code: code.value.trim(),
            name: name.value.trim(),
            description: description.value.trim(),
            type: typeSelect.value,
            parent_lab_id: typeSelect.value === 'external' ? Number(parentSelect.value) : 0,
            auto_send_email: autoSendCheckbox?.checked ?? lab.auto_send_email,
            service_email: serviceEmailInput?.value.trim() ?? lab.service_email,
          });
          new Notice('Лаборатория обновлена');
        } else {
          const id = await this.plugin.syncService.createLab({
            code: code.value.trim(),
            name: name.value.trim(),
            description: description.value.trim() || undefined,
            type: typeSelect.value,
            parent_lab_id: typeSelect.value === 'external' ? Number(parentSelect.value) : undefined,
          });
          this.labId = id;
          new Notice('Лаборатория создана');
        }
        this.labs = await this.plugin.syncService.listLabs();
        this.refreshLabSwitcher();
        if (this.labId !== null && this.labSwitchEl.querySelector(`option[value="${this.labId}"]`)) {
          this.labSwitchEl.value = String(this.labId);
        }
        await this.renderSettings();
      } catch (e: unknown) {
        new Notice(`Ошибка: ${errorMessage(e)}`);
      }
    });
  }

  // ---- Контент (фасад: заглушки) ----

  private currentLabName(): string {
    const lab = this.labs.find(l => l.id === this.labId);
    return lab ? lab.name || lab.code : '—';
  }

  private async renderPage(): Promise<void> {
    const meta = PAGE_META[this.key];
    this.crumbEl.setText(`${this.currentLabName()} · ${meta.title}`);
    this.pageTitleEl.setText(meta.title);
    this.pageSubEl.setText(meta.sub);

    this.bodyEl.empty();

    switch (this.key) {
      case 'requests':
        await this.renderRequests();
        return;
      case 'queue':
        await this.renderQueueBoard();
        return;
      case 'results':
        await this.renderRequests(r => r.status === 'completed', 'completed');
        return;
      case 'methods':
        await this.renderMethods();
        return;
      case 'objects':
        await this.renderObjects();
        return;
      case 'inventors':
        await this.renderInventors();
        return;
      case 'equipment':
        await this.renderEquipment();
        return;
      case 'lab-members':
        await this.renderLabMembers();
        return;
      case 'telegram':
        await this.renderTelegramSection();
        return;
      case 'settings':
        await this.renderSettings();
        return;
    }
  }

  // ---- Telegram-уведомления по проектам (2026-10-18) ----

  /** Раздел «Уведомления → Telegram» (admin/superadmin). Список проектов; в
   * карточке проекта — свои правила и унаследованные (с переопределением и
   * исключением). Дизайн:
   * docs/superpowers/specs/2026-10-18-sbe-lims-telegram-project-notifications-design.md. */
  private async renderTelegramSection(): Promise<void> {
    if (!this.canAdmin) {
      this.bodyEl.createDiv({ cls: 'tn-lims-meta tn-lims-p24' }).setText('Раздел доступен администраторам.');
      return;
    }
    let projects: LabProject[] = [];
    try {
      projects = await this.plugin.syncService.listProjects();
    } catch (e: unknown) {
      this.bodyEl.createDiv({ cls: 'tn-lims-meta' }).setText(`Не удалось загрузить проекты: ${errorMessage(e)}`);
      return;
    }
    this.bodyEl.createDiv({ cls: 'tn-lims-meta tn-lims-mb8' }).setText(
      'Правило проекта: метод, каналы и события. Дочерний проект наследует правило предка, пока не задаст ' +
      'своё или не исключит его. Канал — chat id Telegram; бот должен быть администратором канала.',
    );
    if (projects.length === 0) {
      this.bodyEl.createDiv({ cls: 'tn-lims-meta' }).setText('Проектов нет.');
      return;
    }
    for (const project of orderedProjectList(projects)) {
      const card = this.bodyEl.createDiv({ cls: 'tn-lims-method tn-lims-mb8' });
      const title = `📨 ${project.name || project.code}${project.is_ekn ? ' (ЕКН)' : ''}`;
      this.renderCollapsibleSection(card, title, (body) => {
        void this.renderTelegramProjectRules(body, project);
      });
    }
  }

  /** Правила одного проекта: свои (редактируемые) и унаследованные. */
  private async renderTelegramProjectRules(body: HTMLElement, project: LabProject): Promise<void> {
    body.empty();
    const loading = body.createDiv({ cls: 'tn-lims-meta', text: 'Загрузка…' });
    let own: TelegramRule[] = [];
    let inherited: TelegramInheritedRule[] = [];
    try {
      const res = await this.plugin.syncService.getTelegramRules(project.id);
      own = res.own;
      inherited = res.inherited;
    } catch (e: unknown) {
      loading.setText(`Не удалось загрузить правила: ${errorMessage(e)}`);
      return;
    }
    loading.remove();

    // Канал-центричная модель: карточка = канал + отмеченные методы. У метода
    // в проекте один канал (сервер это же и проверяет).
    interface ChannelCard {
      chat_id: string;
      label: string;
      thread_id: number;
      on_created: boolean;
      on_completed: boolean;
      with_attachment: boolean;
      method_ids: number[];
    }
    const cards: ChannelCard[] = [];
    const excluded = new Set<number>();
    const cardByKey = new Map<string, ChannelCard>();
    const keyOf = (chat: string, thread: number): string => `${chat}#${thread}`;
    for (const r of own) {
      if (r.deleted) {
        excluded.add(r.method_id);
        continue;
      }
      // У метода может быть несколько каналов; события у каждого свои (у старых
      // записей их нет — тогда берём флаги правила).
      for (const ch of r.channels || []) {
        const key = keyOf(ch.chat_id, ch.thread_id ?? 0);
        let card = cardByKey.get(key);
        if (!card) {
          card = {
            chat_id: ch.chat_id,
            label: ch.label || '',
            thread_id: ch.thread_id ?? 0,
            on_created: ch.on_created ?? r.on_created,
            on_completed: ch.on_completed ?? r.on_completed,
            with_attachment: ch.with_attachment ?? r.with_attachment,
            method_ids: [],
          };
          cardByKey.set(key, card);
          cards.push(card);
        }
        if (!card.method_ids.includes(r.method_id)) card.method_ids.push(r.method_id);
      }
    }

    const listEl = body.createDiv();
    const redraw = (): void => {
      listEl.empty();
      if (cards.length === 0) {
        listEl.createDiv({ cls: 'tn-lims-meta' }).setText('Каналов нет — добавьте канал и отметьте методы.');
      }
      cards.forEach((card, idx) =>
        this.renderTelegramChannelCard(listEl, card, () => {
          cards.splice(idx, 1);
          redraw();
        }, redraw),
      );
      if (excluded.size > 0) {
        listEl.createEl('h4', { text: 'Исключено (не наследуется)' });
        for (const mid of [...excluded]) {
          const row = listEl.createDiv({ cls: 'tn-lims-flex tn-lims-mb8' });
          row.createSpan({ cls: 'tn-lims-meta', text: this.methodName(mid) });
          const back = row.createEl('button', { cls: 'tn-btn tn-btn-ghost', text: '↩ Вернуть' });
          back.addEventListener('click', () => {
            excluded.delete(mid);
            redraw();
          });
        }
      }
      if (inherited.length > 0) {
        listEl.createEl('h4', { text: 'Унаследовано от предков' });
        for (const inh of inherited) this.renderTelegramInheritedRow(listEl, inh, cards, excluded, redraw);
      }

      const actions = listEl.createDiv({ cls: 'tn-lims-flex tn-lims-mb8' });
      const addBtn = actions.createEl('button', { cls: 'tn-btn tn-btn-ghost', text: '＋ Канал' });
      addBtn.addEventListener('click', () => {
        cards.push({
          chat_id: '',
          label: '',
          thread_id: 0,
          on_created: true,
          on_completed: true,
          with_attachment: false,
          method_ids: [],
        });
        redraw();
      });
      const saveBtn = actions.createEl('button', { cls: 'tn-btn', text: '💾 Сохранить' });
      saveBtn.addEventListener('click', () => {
        void (async () => {
          // Проверки: канал с методами обязан иметь chat id; один и тот же
          // адрес (chat + тема) не должен встречаться дважды.
          const seenDest = new Set<string>();
          for (const card of cards) {
            const chatId = card.chat_id.trim();
            if (!chatId && card.method_ids.length === 0) continue;
            if (!chatId) {
              new Notice('Укажите chat id канала');
              return;
            }
            if (card.method_ids.length === 0) {
              new Notice(`У канала ${card.label.trim() || chatId} не отмечено ни одного метода`);
              return;
            }
            const dest = `${chatId}#${card.thread_id}`;
            if (seenDest.has(dest)) {
              new Notice(`Канал ${card.label.trim() || chatId} указан дважды`);
              return;
            }
            seenDest.add(dest);
          }
          // Собираем по методу: у метода может быть НЕСКОЛЬКО каналов, и у
          // каждого канала свои события (напр. «Создана» в один, «Выполнена» в
          // другой). Флаги уровня правила — объединение (запасной вариант).
          const byMethod = new Map<number, TelegramRule>();
          for (const card of cards) {
            const chatId = card.chat_id.trim();
            if (!chatId) continue;
            for (const mid of card.method_ids) {
              let rule = byMethod.get(mid);
              if (!rule) {
                rule = {
                  method_id: mid,
                  deleted: false,
                  channels: [],
                  on_created: false,
                  on_completed: false,
                  with_attachment: false,
                };
                byMethod.set(mid, rule);
              }
              rule.channels.push({
                chat_id: chatId,
                label: card.label.trim(),
                thread_id: card.thread_id,
                on_created: card.on_created,
                on_completed: card.on_completed,
                with_attachment: card.with_attachment,
              });
              rule.on_created = rule.on_created || card.on_created;
              rule.on_completed = rule.on_completed || card.on_completed;
              rule.with_attachment = rule.with_attachment || card.with_attachment;
            }
          }
          const rules: TelegramRule[] = [...byMethod.values()];
          for (const mid of excluded) {
            if (byMethod.has(mid)) continue;
            rules.push({
              method_id: mid,
              deleted: true,
              channels: [],
              on_created: false,
              on_completed: false,
              with_attachment: false,
            });
          }
          try {
            await this.plugin.syncService.saveTelegramRules(project.id, rules);
            new Notice('Правила сохранены');
            await this.renderTelegramProjectRules(body, project);
          } catch (e: unknown) {
            new Notice(`Ошибка: ${errorMessage(e)}`);
          }
        })();
      });
    };
    redraw();
  }

  /** Карточка канала: реквизиты, события и чекбоксы методов. */
  private renderTelegramChannelCard(
    parent: HTMLElement,
    card: { chat_id: string; label: string; thread_id: number; on_created: boolean; on_completed: boolean; with_attachment: boolean; method_ids: number[] },
    onDelete: () => void,
    redraw: () => void,
  ): void {
    const box = parent.createDiv({ cls: 'tn-lims-method tn-lims-mb8' });
    const head = box.createDiv({ cls: 'tn-lims-flex' });
    const idIn = head.createEl('input', { cls: 'tn-lims-input', attr: { placeholder: 'chat id группы (-100…)', value: card.chat_id } });
    idIn.addEventListener('input', () => { card.chat_id = idIn.value.trim(); });
    const lblIn = head.createEl('input', { cls: 'tn-lims-input', attr: { placeholder: 'подпись канала', value: card.label } });
    lblIn.addEventListener('input', () => { card.label = lblIn.value; });
    // Тема форум-супергруппы: пусто — «General». Id темы — из ссылки
    // «Скопировать ссылку» у темы: https://t.me/c/<группа>/<thread_id>.
    const thrIn = head.createEl('input', {
      cls: 'tn-lims-input',
      attr: { placeholder: 'тема (id)', type: 'number', min: '0', value: card.thread_id ? String(card.thread_id) : '' },
    });
    thrIn.addEventListener('input', () => { card.thread_id = Number(thrIn.value) || 0; });
    const test = head.createEl('button', { cls: 'tn-btn tn-btn-ghost', text: 'Тест' });
    test.addEventListener('click', () => {
      void (async () => {
        const id = card.chat_id.trim();
        if (!id) {
          new Notice('Сначала укажите chat id');
          return;
        }
        try {
          await this.plugin.syncService.testTelegramRule(id, card.thread_id ?? 0);
          new Notice('Сообщение отправлено');
        } catch (e: unknown) {
          new Notice(`Ошибка: ${errorMessage(e)}`);
        }
      })();
    });
    const del = head.createEl('button', { cls: 'tn-btn tn-btn-ghost', text: '✖' });
    del.addEventListener('click', onDelete);

    const trig = box.createDiv({ cls: 'tn-lims-flex tn-lims-mb8' });
    const mkCheck = (label: string, get: () => boolean, set: (v: boolean) => void): void => {
      const l = trig.createEl('label', { cls: 'tn-lims-flex' });
      const cb = l.createEl('input', { attr: { type: 'checkbox' } });
      cb.checked = get();
      cb.addEventListener('change', () => set(cb.checked));
      l.createSpan({ text: ' ' + label });
    };
    mkCheck('Создана', () => card.on_created, (v) => { card.on_created = v; });
    mkCheck('Выполнена', () => card.on_completed, (v) => { card.on_completed = v; });
    mkCheck('с вложением (DOCX-отчёт)', () => card.with_attachment, (v) => { card.with_attachment = v; });

    box.createDiv({ cls: 'tn-lims-meta', text: 'Методы, которые шлют в этот канал:' });
    if (this.plugin.methods.length === 0) {
      box.createDiv({ cls: 'tn-lims-meta', text: 'Справочник методов не загружен.' });
      return;
    }
    const grid = box.createDiv({ cls: 'tn-lims-tg-methods' });
    for (const m of this.plugin.methods) {
      // Один и тот же метод можно отметить в нескольких каналах — события
      // задаются на канал (напр. «Создана» в один, «Выполнена» в другой).
      const l = grid.createEl('label', { cls: 'tn-lims-flex' });
      const cb = l.createEl('input', { attr: { type: 'checkbox' } });
      cb.checked = card.method_ids.includes(m.id);
      cb.addEventListener('change', () => {
        const at = card.method_ids.indexOf(m.id);
        if (cb.checked && at < 0) card.method_ids.push(m.id);
        if (!cb.checked && at >= 0) card.method_ids.splice(at, 1);
      });
      l.createSpan({ text: ` ${m.code}${m.name ? ' — ' + m.name : ''}` });
    }
  }

  /** Унаследованное правило: только чтение; «Переопределить» переносит его в
   * свою карточку канала, «Исключить» — гасит метод у этого проекта. */
  private renderTelegramInheritedRow(
    parent: HTMLElement,
    inh: TelegramInheritedRule,
    cards: { chat_id: string; label: string; thread_id: number; on_created: boolean; on_completed: boolean; with_attachment: boolean; method_ids: number[] }[],
    excluded: Set<number>,
    redraw: () => void,
  ): void {
    const row = parent.createDiv({ cls: 'tn-lims-flex tn-lims-mb8' });
    const chList = inh.channels || [];
    const chanText =
      chList
        .map((c) => {
          const ev = [c.on_created ?? inh.on_created ? 'создана' : '', c.on_completed ?? inh.on_completed ? 'выполнена' : '']
            .filter(Boolean)
            .join('/');
          return `${c.label || c.chat_id}${c.thread_id ? ` · тема ${c.thread_id}` : ''}${ev ? ` (${ev})` : ''}`;
        })
        .join(', ') || '—';
    row.createDiv({ cls: 'tn-lims-meta' }).setText(
      `${this.methodName(inh.method_id)} → ${chanText}, унаследовано от «${inh.source_project_name || '#' + inh.source_project_id}»`,
    );
    const override = row.createEl('button', { cls: 'tn-btn tn-btn-ghost', text: 'Переопределить' });
    override.addEventListener('click', () => {
      // Переносим метод во все каналы унаследованного правила (у него их может
      // быть несколько — события у каждого свои).
      const chs = chList.length > 0 ? chList : [{ chat_id: '', label: '', thread_id: 0 }];
      for (const c of chs) {
        const key = `${c.chat_id.trim()}#${c.thread_id ?? 0}`;
        let card = cards.find((x) => `${x.chat_id.trim()}#${x.thread_id}` === key);
        if (!card) {
          card = {
            chat_id: c.chat_id,
            label: c.label || '',
            thread_id: c.thread_id ?? 0,
            on_created: c.on_created ?? inh.on_created,
            on_completed: c.on_completed ?? inh.on_completed,
            with_attachment: c.with_attachment ?? inh.with_attachment,
            method_ids: [],
          };
          cards.push(card);
        }
        if (!card.method_ids.includes(inh.method_id)) card.method_ids.push(inh.method_id);
      }
      excluded.delete(inh.method_id);
      redraw();
    });
    const exclude = row.createEl('button', { cls: 'tn-btn tn-btn-ghost', text: 'Исключить' });
    exclude.addEventListener('click', () => {
      for (const c of cards) {
        const at = c.method_ids.indexOf(inh.method_id);
        if (at >= 0) c.method_ids.splice(at, 1);
      }
      excluded.add(inh.method_id);
      redraw();
    });
  }

  // ---- (наполнение: методы прошлой вьюхи, будут подключены к узлам дерева) ----

  /** Переход из справочника «Объекты» к заявкам конкретного объекта (нужен
   * из-за объединения дублей объектов в справочнике — 2026-08-21: у одного
   * объекта может быть много заявок, в т.ч. объекты-плейсхолдеры «без
   * названия», у которых иначе не отличить, какая заявка к ним относится). */
  private async showRequestsForObject(objectId: number, objectLabel: string): Promise<void> {
    this.key = 'requests';
    this.syncNavActive();
    const title = `Заявки объекта «${objectLabel}»`;
    this.crumbEl.setText(`${this.currentLabName()} · ${title}`);
    this.pageTitleEl.setText(title);
    this.pageSubEl.setText('Отфильтровано по объекту из справочника «Объекты»');
    await this.renderRequests(r => r.object_id === objectId);
  }

  /** Список заявок (возврат из карточки). Опциональный фильтр — для «Очереди»/«Результатов»/
   * объектно-скоупированного вида; комбинируется по И с панелью фильтров ниже
   * (см. matchesRequestFilters) — панель не заменяет caller-предикат, а сужает его. */
  private async renderRequests(filter?: (r: LimsRequest) => boolean, mode: RequestListMode = 'all'): Promise<void> {
    this.currentRequestsFilter = filter;
    this.currentRequestsMode = mode;
    this.bodyEl.empty();
    this.renderRequestsFilterBar(this.bodyEl);
    const listEl = this.bodyEl.createDiv();
    listEl.createDiv({ cls: 'tn-lims-meta', text: 'Загрузка…' });
    try {
      let requests = await this.plugin.syncService.listRequests();
      if (filter) requests = requests.filter(filter);
      requests = requests.filter(r => this.matchesRequestFilters(r));
      // Порядок — общее правило всех приложений (2026-09-17, см.
      // sbe-core/src/utils/request-sort.ts): без фильтра — по дате поступления,
      // «Активные» — сперва «В работе», затем «Образцы получены», затем
      // остальные, «Завершённые» — по дате закрытия. Раньше список шёл по
      // номеру (year + seq, 2026-08-21), который зависит от года и лаборатории
      // и с реальным порядком поступления совпадает не всегда. Статус в панели
      // фильтров сильнее режима страницы: человек выбрал его руками.
      requests = sortRequestsForList(
        requests, this.filterStatus === 'all' ? this.currentRequestsMode : this.filterStatus,
        this.currentRequestSort());
      listEl.empty();
      for (const r of requests) {
        const card = listEl.createDiv({ cls: 'tn-lims-req-card' });
        card.addEventListener('click', () => this.renderRequestDetail(r));
        const head = card.createDiv({ cls: 'tn-lims-req-card-head' });
        // Списки заявок ("Все заявки"/"Очередь лаборатории", 2026-08-24, по
        // прямому запросу пользователя — частичный откат) — единственное
        // место, где показывается короткий "лабораторный" номер (lab_number,
        // без кода проекта); везде остальном (деталь заявки, протокол,
        // имя файла) — полный fullRequestNumber (customer_number).
        head.createEl('h4', { text: `№ ${requestNumberLabel(r)}` });
        head.createSpan({ cls: 'tn-lims-req-card-status', text: STATUS_LABELS[r.status] || r.status });
        card.createDiv({ cls: 'tn-lims-req-card-title', text: r.title || '(без названия)' });
        const meta = card.createDiv({ cls: 'tn-lims-req-card-meta' });
        meta.createSpan({ text: `🔬 ${this.objectName(r.object_id)}` });
        meta.createSpan({ text: `🧪 ${this.methodName(r.method_id)}` });
      }
      if (requests.length === 0) {
        listEl.createDiv({ cls: 'tn-lims-meta tn-lims-p24' }).setText('Нет заявок.');
      }
    } catch (e: unknown) {
      listEl.empty();
      listEl.createDiv({ cls: 'tn-lims-error' }).setText(`Ошибка: ${errorMessage(e)}`);
    }
  }

  /** Выбранный порядок списка заявок (2026-10-03, прямой запрос пользователя):
   * хранится в настройках плагина, переживает перезапуск. 'default' — прежнее
   * правило по фильтру статуса; остальные — явное поле+направление. */
  private currentRequestSort(): RequestSortKey {
    const v = this.plugin.settings.requestSort;
    return v === 'created-asc' || v === 'created-desc'
      || v === 'completed-asc' || v === 'completed-desc' ? v : 'default';
  }

  private async setRequestSort(key: RequestSortKey): Promise<void> {
    this.plugin.settings.requestSort = key;
    await this.plugin.saveSettings();
    await this.renderRequests(this.currentRequestsFilter, this.currentRequestsMode);
  }

  /** Панель фильтров списка заявок (2026-09-04, по образцу sbe-requests
   * requests-view.ts, реализовано независимо — общего UI-кода между плагинами
   * нет): дата/метод/название объекта/идентификатор/партия/заказчик — каждое
   * поле активно, только если не пусто, все активные комбинируются по И (см.
   * matchesRequestFilters). Меняет поля класса и перерисовывает весь список
   * (renderRequests) с тем же caller-фильтром (currentRequestsFilter). */
  private renderRequestsFilterBar(container: HTMLElement): void {
    const scheduleFilterRerender = (): void => {
      if (this.filterTimeout) window.clearTimeout(this.filterTimeout);
      // 1200мс (х3 от исходных 400) — по просьбе пользователя, не успевал
      // набрать текст в полях фильтра до перерисовки.
      this.filterTimeout = window.setTimeout(() => { void this.renderRequests(this.currentRequestsFilter, this.currentRequestsMode); }, 1200);
    };

    const filterBar = container.createDiv({ cls: 'tn-lims-filterbar tn-lims-mb8' });

    const dateGroup = filterBar.createDiv({ cls: 'tn-lims-filter-group' });
    dateGroup.createEl('label', { text: 'Дата', cls: 'tn-lims-filter-lbl' });
    const dateRow = dateGroup.createDiv({ cls: 'tn-lims-filter-daterow' });
    const dateFromInput = dateRow.createEl('input', { attr: { type: 'date' }, cls: 'tn-lims-input' });
    dateFromInput.value = this.filterDateFrom;
    dateRow.createSpan({ cls: 'tn-lims-filter-date-sep', text: '—' });
    const dateToInput = dateRow.createEl('input', { attr: { type: 'date' }, cls: 'tn-lims-input' });
    dateToInput.value = this.filterDateTo;
    dateFromInput.addEventListener('change', () => {
      this.filterDateFrom = dateFromInput.value;
      void this.renderRequests(this.currentRequestsFilter, this.currentRequestsMode);
    });
    dateToInput.addEventListener('change', () => {
      this.filterDateTo = dateToInput.value;
      void this.renderRequests(this.currentRequestsFilter, this.currentRequestsMode);
    });

    const methodGroup = filterBar.createDiv({ cls: 'tn-lims-filter-group' });
    methodGroup.createEl('label', { text: 'Метод', cls: 'tn-lims-filter-lbl' });
    const methodSelect = methodGroup.createEl('select', { cls: 'tn-lims-select' });
    methodSelect.createEl('option', { value: '', text: '— Все —' });
    for (const m of this.plugin.methods) {
      methodSelect.createEl('option', { value: String(m.id), text: `${m.code}${m.name ? ' — ' + m.name : ''}` });
    }
    methodSelect.value = this.filterMethodId !== null ? String(this.filterMethodId) : '';
    methodSelect.addEventListener('change', () => {
      this.filterMethodId = methodSelect.value ? Number(methodSelect.value) : null;
      void this.renderRequests(this.currentRequestsFilter, this.currentRequestsMode);
    });

    const statusGroup = filterBar.createDiv({ cls: 'tn-lims-filter-group' });
    statusGroup.createEl('label', { text: 'Статус', cls: 'tn-lims-filter-lbl' });
    const statusSelect = statusGroup.createEl('select', { cls: 'tn-lims-select' });
    statusSelect.createEl('option', { value: 'all', text: 'Все' });
    statusSelect.createEl('option', { value: 'active', text: 'Активные' });
    statusSelect.createEl('option', { value: 'completed', text: 'Завершённые' });
    statusSelect.value = this.filterStatus;
    statusSelect.addEventListener('change', () => {
      this.filterStatus = statusSelect.value as 'all' | 'active' | 'completed';
      void this.renderRequests(this.currentRequestsFilter, this.currentRequestsMode);
    });

    const sortGroup = filterBar.createDiv({ cls: 'tn-lims-filter-group' });
    sortGroup.createEl('label', { text: 'Сортировка', cls: 'tn-lims-filter-lbl' });
    const sortSelect = sortGroup.createEl('select', { cls: 'tn-lims-select' });
    sortSelect.createEl('option', { value: 'default', text: '— По умолчанию —' });
    sortSelect.createEl('option', { value: 'created-desc', text: 'Дата создания: сначала новые' });
    sortSelect.createEl('option', { value: 'created-asc', text: 'Дата создания: сначала старые' });
    sortSelect.createEl('option', { value: 'completed-desc', text: 'Дата завершения: сначала новые' });
    sortSelect.createEl('option', { value: 'completed-asc', text: 'Дата завершения: сначала старые' });
    sortSelect.value = this.currentRequestSort();
    sortSelect.addEventListener('change', () => {
      void this.setRequestSort(sortSelect.value as RequestSortKey);
    });

    const priorityGroup = filterBar.createDiv({ cls: 'tn-lims-filter-group' });
    priorityGroup.createEl('label', { text: 'Важность', cls: 'tn-lims-filter-lbl' });
    const priorityFilterSelect = priorityGroup.createEl('select', { cls: 'tn-lims-select' });
    priorityFilterSelect.createEl('option', { value: '', text: 'Все' });
    priorityFilterSelect.createEl('option', { value: 'normal', text: 'Обычный' });
    priorityFilterSelect.createEl('option', { value: 'critical', text: 'Критический' });
    priorityFilterSelect.createEl('option', { value: 'blocker', text: 'Блокирующий' });
    priorityFilterSelect.value = this.filterPriority;
    priorityFilterSelect.addEventListener('change', () => {
      this.filterPriority = priorityFilterSelect.value;
      void this.renderRequests(this.currentRequestsFilter, this.currentRequestsMode);
    });

    const objNameGroup = filterBar.createDiv({ cls: 'tn-lims-filter-group' });
    objNameGroup.createEl('label', { text: 'Название объекта', cls: 'tn-lims-filter-lbl' });
    const objNameInput = objNameGroup.createEl('input', { attr: { type: 'text', placeholder: 'Название объекта' }, cls: 'tn-lims-input' });
    objNameInput.value = this.filterObjectName;
    objNameInput.addEventListener('input', () => {
      this.filterObjectName = objNameInput.value;
      scheduleFilterRerender();
    });

    const idGroup = filterBar.createDiv({ cls: 'tn-lims-filter-group' });
    idGroup.createEl('label', { text: 'Идентификатор', cls: 'tn-lims-filter-lbl' });
    const idInput = idGroup.createEl('input', {
      attr: { type: 'text', placeholder: '№ заказчику / лаборатории / внешний / ID' }, cls: 'tn-lims-input',
    });
    idInput.value = this.filterIdentifier;
    idInput.addEventListener('input', () => {
      this.filterIdentifier = idInput.value;
      scheduleFilterRerender();
    });

    const batchGroup = filterBar.createDiv({ cls: 'tn-lims-filter-group' });
    batchGroup.createEl('label', { text: 'Партия', cls: 'tn-lims-filter-lbl' });
    const batchInput = batchGroup.createEl('input', { attr: { type: 'text', placeholder: 'Номер партии' }, cls: 'tn-lims-input' });
    batchInput.value = this.filterBatch;
    batchInput.addEventListener('input', () => {
      this.filterBatch = batchInput.value;
      scheduleFilterRerender();
    });

    const ownerGroup = filterBar.createDiv({ cls: 'tn-lims-filter-group' });
    ownerGroup.createEl('label', { text: 'Заказчик', cls: 'tn-lims-filter-lbl' });
    const ownerInput = ownerGroup.createEl('input', { attr: { type: 'text', placeholder: 'Email заказчика' }, cls: 'tn-lims-input' });
    ownerInput.value = this.filterOwnerEmail;
    ownerInput.addEventListener('input', () => {
      this.filterOwnerEmail = ownerInput.value;
      scheduleFilterRerender();
    });

    const resetBtn = filterBar.createEl('button', { text: '✖ Сбросить фильтры', cls: 'tn-btn tn-btn-ghost tn-lims-filter-reset' });
    resetBtn.addEventListener('click', () => {
      this.filterDateFrom = '';
      this.filterDateTo = '';
      this.filterMethodId = null;
      this.filterStatus = 'all';
      this.filterObjectName = '';
      this.filterIdentifier = '';
      this.filterBatch = '';
      this.filterOwnerEmail = '';
      void this.renderRequests(this.currentRequestsFilter, this.currentRequestsMode);
    });
  }

  /** Проверка одной заявки против всех активных полей панели фильтров (все —
   * по И, пустое поле не ограничивает). Партия — через object_id →
   * characteristics.batch_number (см. приведение типа в renderRequestDetail,
   * ~1149, тот же паттерн: characteristics типизирован как Record<string,
   * unknown> в LabObject, здесь читаем то же поле). */
  private matchesRequestFilters(r: LimsRequest): boolean {
    if (this.filterDateFrom) {
      const fromMs = new Date(`${this.filterDateFrom}T00:00:00`).getTime();
      if (new Date(r.created_at).getTime() < fromMs) return false;
    }
    if (this.filterDateTo) {
      const toMs = new Date(`${this.filterDateTo}T23:59:59.999`).getTime();
      if (new Date(r.created_at).getTime() > toMs) return false;
    }
    if (this.filterMethodId !== null && r.method_id !== this.filterMethodId) return false;
    if (this.filterStatus === 'active' && r.status === 'completed') return false;
    if (this.filterStatus === 'completed' && r.status !== 'completed') return false;
    // Важность у старых заявок может быть пустой — считаем её обычной, так же
    // как priorityRank в request-sort.ts и подпись в priorityLabel.
    if (this.filterPriority && (r.priority || 'normal') !== this.filterPriority) return false;
    const objNameQ = this.filterObjectName.trim().toLowerCase();
    if (objNameQ && !this.objectName(r.object_id).toLowerCase().includes(objNameQ)) return false;
    const idQ = this.filterIdentifier.trim().toLowerCase();
    if (idQ) {
      const hit = r.customer_number.toLowerCase().includes(idQ) ||
        r.lab_number.toLowerCase().includes(idQ) ||
        r.external_id.toLowerCase().includes(idQ) ||
        String(r.id).includes(idQ);
      if (!hit) return false;
    }
    const batchQ = this.filterBatch.trim().toLowerCase();
    if (batchQ) {
      const obj = this.objects.find(o => o.id === r.object_id);
      const chars = obj?.characteristics as { batch_number?: unknown } | undefined;
      const batch = chars?.batch_number;
      if (batch === undefined || !String(batch).toLowerCase().includes(batchQ)) return false;
    }
    const ownerQ = this.filterOwnerEmail.trim().toLowerCase();
    if (ownerQ && !r.owner_email.toLowerCase().includes(ownerQ)) return false;
    return true;
  }

  // ---- Kanban-доска «Очередь лаборатории» (2026-08-24) ----
  //
  // 4 колонки: new/received/processing/completed (маппинг подтверждён — подпись
  // processing "🟡 В работе" буквально равна названию колонки 3). Колонки 2/3
  // делятся на ячейки по испытателям лабы (lab_members.role IN ('lab_operator',
  // 'lab_admin')); руководитель (canAdmin ИЛИ lab_admin именно этой лабы,
  // 2026-08-24 — делегированные полномочия) двигает карточки свободно, испытатель
  // (lab_operator) — только свои уже назначенные (между своими ячейками 2⇄3,
  // дальше в 4), либо забирает СЕБЕ неназначенную заявку прямо из колонки 1 — в
  // свою ячейку колонки 2 ИЛИ 3 (2026-09-03 — раньше сервер разрешал самозабор
  // только в колонку 2, хотя подписи "В работу"/"В работе" легко перепутать при
  // перетаскивании; расширено, чтобы перетаскивание сразу в 3-ю не отклонялось
  // как "нет прав"). Авторизация реально проверяется на сервере (kanban.go,
  // canApplyKanbanMove) —
  // клиентские предикаты ниже только скрывают то, что заведомо будет отклонено,
  // не единственная защита.

  /** Ростер лабы заявки (для деления колонок 2/3 на ячейки и для пикера в детали).
   * Внешняя лаба не имеет своих lab_members — резолвим в parent_lab_id, как и
   * остальной код в этом файле (см. renderSettingsLabRow). */
  private async fetchLabRoster(labId: number): Promise<LabMember[]> {
    const lab = this.labs.find(l => l.id === labId);
    const resolvedId = lab?.parent_lab_id || labId;
    try {
      return await this.plugin.syncService.listLabMembers(resolvedId);
    } catch (e: unknown) {
      return []; // не участник этой лабы (403 от сервера) — контролы просто скрываются
    }
  }

  private testersOf(roster: LabMember[]): LabMember[] {
    return roster.filter(m => m.role === 'lab_operator' || m.role === 'lab_admin');
  }

  private myRoleIn(roster: LabMember[]): string {
    return roster.find(m => m.email === this.myEmail)?.role || '';
  }

  /** Лабы, где текущий пользователь — lab_admin (делегированные полномочия,
   * 2026-08-24) — нужно для гейтинга «Методов» (метод может принадлежать
   * нескольким лабам, достаточно администрировать одну из них). Не вызывать
   * для глобального admin+ — там всё разрешено без этого списка. */
  private async myAdminLabIds(): Promise<Set<number>> {
    const ids = new Set<number>();
    await Promise.all(this.labs.map(async (lab) => {
      const roster = await this.fetchLabRoster(lab.id);
      if (this.myRoleIn(roster) === 'lab_admin') ids.add(lab.id);
    }));
    return ids;
  }

  /** true — глобальный admin+, либо lab_admin ХОТЯ БЫ ОДНОЙ (любой) лабы (2026-09-04,
   * делегированные полномочия: раздел «Настройки» — лаборатории, назначение
   * администраторов, уведомления о поверке — доступен не только app-роли
   * admin/superadmin, но и lab_admin, у которого нет никакой app-роли вовсе;
   * см. lab-service requireAnyLabAdmin/requireLabAdminOf). */
  private async canOpenSettings(): Promise<boolean> {
    return this.canAdmin || (await this.myAdminLabIds()).size > 0;
  }

  private async renderQueueBoard(): Promise<void> {
    this.bodyEl.empty();
    if (!this.labId) {
      this.bodyEl.createDiv({ cls: 'tn-lims-meta tn-lims-p24' }).setText('Выберите лабораторию.');
      return;
    }
    this.bodyEl.createDiv({ cls: 'tn-lims-meta', text: 'Загрузка…' });
    try {
      const roster = await this.fetchLabRoster(this.labId);
      const testers = this.testersOf(roster);
      const myLabRole = this.myRoleIn(roster);
      // lab_admin ИМЕННО этой лабы — тоже руководитель (2026-08-24, делегированные
      // полномочия), не только глобальный admin/superadmin.
      const isLabHead = this.canAdmin || myLabRole === 'lab_admin';
      const all = await this.plugin.syncService.listRequests();
      const requests = all.filter(r => r.lab_id === this.labId);
      this.bodyEl.empty();

      const board = this.bodyEl.createDiv({ cls: 'tn-lims-kanban' });
      // «Новые заявки» — сперва блокирующие, затем критичные, затем обычные;
      // внутри важности недавно поступившие сверху (2026-09-17, прямой запрос
      // пользователя). Остальные колонки порядок не меняют: там карточки
      // разложены по испытателям, и важность внутри ячейки уже видна цветом.
      const newQueue = sortRequestsByPriority(requests.filter(r => r.status === 'new'));
      this.renderFlatKanbanColumn(board, 'Новые заявки', newQueue, 'new',
        () => isLabHead || myLabRole !== '', // можно тащить: руководитель, либо любой испытатель (самозабор — цель проверяет ячейка колонки 2)
        () => isLabHead,                     // дропнуть ОБРАТНО в "новые" (снять назначение) — только руководитель
        () => '');
      this.renderPerTesterKanbanColumn(board, 'В работу', requests.filter(r => r.status === 'received'),
        'received', testers, isLabHead, myLabRole);
      this.renderPerTesterKanbanColumn(board, 'В работе', requests.filter(r => r.status === 'processing'),
        'processing', testers, isLabHead, myLabRole);
      const completed = requests.filter(r => r.status === 'completed' && withinCompletedWindow(r.completed_at));
      this.renderFlatKanbanColumn(board, 'Завершённые', completed, 'completed',
        () => isLabHead, // из завершённых обратно тащит только руководитель (переоткрытие)
        (dragged) => isLabHead || (myLabRole !== '' && dragged.assigned_to === this.myEmail), // завершить может руководитель или тот испытатель, кому назначена карточка
        () => undefined); // исполнителя при завершении не трогаем
    } catch (e: unknown) {
      this.bodyEl.empty();
      this.bodyEl.createDiv({ cls: 'tn-lims-error' }).setText(`Ошибка: ${errorMessage(e)}`);
    }
  }

  /** Колонка без деления на ячейки (1 «Новые» и 4 «Завершённые»).
   * @param canDrag — можно ли тащить конкретную карточку ИЗ этой колонки.
   * @param canDrop — можно ли дропнуть ТЕКУЩУЮ перетаскиваемую карточку В эту колонку.
   * @param assignedToOnDrop — значение assigned_to, которое нужно проставить при
   *   дропе (`undefined` — не трогать, как для «Завершённые», где исполнитель
   *   сохраняется для истории). */
  private renderFlatKanbanColumn(
    board: HTMLElement, title: string, requests: LimsRequest[], targetStatus: string,
    canDrag: (r: LimsRequest) => boolean,
    canDrop: (dragged: LimsRequest) => boolean,
    assignedToOnDrop: (dragged: LimsRequest) => string | undefined,
  ): void {
    const col = board.createDiv({ cls: 'tn-lims-kanban-col' });
    const head = col.createDiv({ cls: 'tn-lims-kanban-col-head' });
    head.createSpan({ text: title });
    head.createSpan({ cls: 'tn-lims-kanban-col-count', text: String(requests.length) });
    const list = col.createDiv();
    for (const r of requests) this.renderKanbanCard(list, r, canDrag(r));
    this.makeDropZone(col, () => {
      const dragged = this.draggedCard;
      if (!dragged || !canDrop(dragged)) return;
      void this.performKanbanMove(dragged, targetStatus, assignedToOnDrop(dragged)).then(() => this.renderQueueBoard());
    });
  }

  /** Колонки 2/3 — одна ячейка на испытателя + хвостовая ячейка «Не назначено»
   * (видна только руководителю, либо когда в ней реально есть неназначенные
   * заявки) — деление чисто визуальное, кто чем занят. Дроп-цель у колонки
   * ОДНА, на весь столбец (2026-09-29, было — по ячейке на испытателя): при
   * длинном списке «Новые заявки» ячейки соседних коротких колонок уезжают
   * наверх и становятся недостижимы при скролле вниз (см. дизайн-спеку
   * 2026-09-29-lims-queue-board-usability-design.md). Кому конкретно
   * назначить — руководитель выбирает в AssigneeModal при дропе; испытатель
   * выбора не имеет (см. onDrop ниже), модалка ему не показывается. */
  private renderPerTesterKanbanColumn(
    board: HTMLElement, title: string, requests: LimsRequest[], targetStatus: string,
    testers: LabMember[], isLabHead: boolean, myLabRole: string,
  ): void {
    const col = board.createDiv({ cls: 'tn-lims-kanban-col' });
    const head = col.createDiv({ cls: 'tn-lims-kanban-col-head' });
    head.createSpan({ text: title });
    head.createSpan({ cls: 'tn-lims-kanban-col-count', text: String(requests.length) });

    const canDrag = (r: LimsRequest): boolean =>
      isLabHead || (myLabRole !== '' && r.assigned_to === this.myEmail);

    const renderCell = (label: string, testerEmail: string): void => {
      const cell = col.createDiv({ cls: 'tn-lims-kanban-cell' });
      cell.createDiv({ cls: 'tn-lims-kanban-cell-head', text: label });
      for (const r of requests.filter(r => r.assigned_to === testerEmail)) {
        this.renderKanbanCard(cell, r, canDrag(r));
      }
    };
    for (const tester of testers) renderCell(tester.email, tester.email);
    const unassigned = requests.filter(r => r.assigned_to === '' || !testers.some(t => t.email === r.assigned_to));
    if (isLabHead || unassigned.length > 0) renderCell('Не назначено', '');

    if (!isLabHead && myLabRole === '') return; // не участник этой лабы — дропнуть сюда нечего
    this.makeDropZone(col, () => {
      const dragged = this.draggedCard;
      if (!dragged) return;
      if (isLabHead) {
        new AssigneeModal(this.app, title, testers, dragged.assigned_to, (email) => {
          void this.performKanbanMove(dragged, targetStatus, email).then(() => this.renderQueueBoard());
        }).open();
        return;
      }
      // Испытатель: выбора нет — либо самозабор неназначенной заявки из
      // «Новых» себе, либо перенос своей же уже назначенной карточки между
      // «В работу»⇄«В работе» (assigned_to не меняется).
      const targetAssignee = dragged.status === 'new' ? this.myEmail : dragged.assigned_to;
      void this.performKanbanMove(dragged, targetStatus, targetAssignee).then(() => this.renderQueueBoard());
    });
  }

  private renderKanbanCard(container: HTMLElement, req: LimsRequest, draggable: boolean): void {
    const card = container.createDiv({ cls: 'tn-lims-kanban-card' });
    if (draggable) {
      card.setAttribute('draggable', 'true');
      card.addEventListener('dragstart', (ev) => { this.draggedCard = req; ev.stopPropagation(); });
      card.addEventListener('dragend', () => { this.draggedCard = null; });
    }
    // Верхняя полоса карточки — номер заявки, окрашенный по важности
    // (2026-09-17, прямой запрос пользователя): блокирующая — красная,
    // критичная — оранжевая, обычная — без заливки. Цвет на всей доске, а не
    // только в «Новых»: заявка не перестаёт быть блокирующей, когда её взяли в
    // работу. Сама важность словом остаётся в карточке заявки — на доске места
    // под текст нет, а цвет читается с расстояния.
    const numEl = card.createDiv({ cls: 'tn-lims-kanban-card-num', text: `№ ${requestNumberLabel(req)}` });
    if (req.priority === 'blocker' || req.priority === 'critical') {
      numEl.addClass(`tn-lims-kanban-card-num--${req.priority}`);
      numEl.setAttr('title', `Приоритет: ${this.priorityLabel(req.priority)}`);
    }
    const body = card.createDiv({ cls: 'tn-lims-kanban-card-body' });
    body.createDiv({ cls: 'tn-lims-meta', text: req.title || '(без названия)' });
    body.createDiv({ cls: 'tn-lims-meta', text: this.methodName(req.method_id) });
    // Дата завершения — явно на карточке колонки «Завершённые» (2026-09-08,
    // прямой запрос пользователя): withinCompletedWindow фильтрует именно по
    // completed_at (не updated_at), но само значение раньше нигде не
    // показывалось — не с чем было сверить глазами, откуда карточка ещё видна.
    if (req.status === 'completed' && req.completed_at) {
      body.createDiv({ cls: 'tn-lims-meta', text: `Завершена: ${this.formatDate(req.completed_at)}` });
    }
    card.addEventListener('click', () => void this.renderRequestDetail(req));
  }

  private makeDropZone(container: HTMLElement, onDrop: () => void): void {
    container.addEventListener('dragover', (ev) => { ev.preventDefault(); container.classList.add('tn-lims-kanban-dropzone-over'); });
    container.addEventListener('dragleave', () => container.classList.remove('tn-lims-kanban-dropzone-over'));
    container.addEventListener('drop', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      container.classList.remove('tn-lims-kanban-dropzone-over');
      onDrop();
    });
  }

  /** Выполняет смену статуса/назначения на сервере (см. kanban.go, handleKanbanMove) —
   * используется и перетаскиванием на доске (renderQueueBoard, дальше сама
   * перерисовывает доску), и контролами в детали заявки (renderRequestDetail,
   * сама перерисовывает деталь свежими данными) — поэтому НЕ решает здесь, что
   * перерисовывать, а просто возвращает обновлённую заявку (`null` — если патч
   * пуст или запрос отклонён/упал). */
  private async performKanbanMove(card: LimsRequest, targetStatus: string, targetAssignedTo?: string): Promise<LimsRequest | null> {
    const patch: { status?: string; assigned_to?: string } = {};
    if (targetStatus !== card.status) patch.status = targetStatus;
    if (targetAssignedTo !== undefined && targetAssignedTo !== card.assigned_to) patch.assigned_to = targetAssignedTo;
    if (Object.keys(patch).length === 0) return null;
    try {
      const updated = await this.plugin.syncService.moveKanbanCard(card.id, patch);
      new Notice('Карточка перемещена');
      return updated;
    } catch (e: unknown) {
      new Notice(`Ошибка: ${errorMessage(e)}`);
      return null;
    }
  }

  private methodName(methodId: number): string {
    const m = this.plugin.methods.find(md => md.id === methodId);
    return m ? `${m.code}${m.name ? ' — ' + m.name : ''}` : `#${methodId}`;
  }

  private objectName(objectId: number): string {
    const obj = this.objects.find(o => o.id === objectId);
    return obj ? obj.name : '—';
  }

  private projectName(projectId: number): string {
    if (projectId <= 0) return 'Без проекта';
    const p = this.projects.find(pr => pr.id === projectId);
    return p ? `${p.code}${p.name ? ' — ' + p.name : ''}` : '—';
  }

  private groupName(groupId: number): string {
    if (groupId <= 0) return '—';
    const g = this.groups.find(gr => gr.id === groupId);
    return g ? g.name : '—';
  }

  /** Подписи важности — один набор на плагины и портал (2026-09-21, решение
   * пользователя). Скобки с пояснением здесь нет: важность в ЛИМС только
   * показывается, выбирают её в плагине «Заявки». */
  private priorityLabel(priority: string): string {
    switch (priority) {
      case 'critical': return 'Критический';
      case 'blocker': return 'Блокирующий';
      case 'normal': return 'Обычный';
      default: return priority || 'Обычный';
    }
  }

  private purposeLabel(purpose: string): string {
    switch (purpose) {
      case 'quality_control': return 'Текущий контроль';
      case 'rnd': return 'НИОКР';
      case 'certification': return 'Сертификация';
      case 'declaration': return 'Декларирование';
      default: return purpose || '—';
    }
  }

  private formatDate(iso: string): string {
    if (!iso) return '—';
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? '—' : d.toLocaleDateString();
  }

  /** Карточка заявки: серии результатов, ввод, расчёт, статус, графики, протокол. */
  private async renderRequestDetail(req: LimsRequest): Promise<void> {
    this.bodyEl.empty();

    const back = this.bodyEl.createEl('button', { text: '← Назад', cls: 'tn-btn tn-btn-ghost' });
    // Возврат — туда, откуда открыли карточку (2026-10-03, исправление): this.key
    // при открытии карточки не меняется, поэтому он и есть источник. Раньше
    // «Назад» всегда звал renderRequests, и из «Очереди лаборатории» человек
    // попадал в «Все заявки», а подсветка сайдбара оставалась на очереди.
    back.addEventListener('click', () => {
      if (this.key === 'queue') void this.renderQueueBoard();
      else void this.renderRequests(this.currentRequestsFilter, this.currentRequestsMode);
    });

    const extIdSuffix = req.external_id ? ` (${req.external_id})` : '';
    this.bodyEl.createEl('h3', { text: `№ ${fullRequestNumber(req)}${extIdSuffix} — ${req.title || 'без названия'}` });

    // Все детали заявки, как у заявителя (sbe-requests) — сразу под номером,
    // единым блоком (2026-08-21, по просьбе пользователя).
    const meta = this.bodyEl.createDiv({ cls: 'tn-lims-meta tn-lims-mb12' });
    meta.createDiv({ text: `Номер заказчику: ${req.customer_number || '—'}` });
    meta.createDiv({ text: `📁 Проект: ${this.projectName(req.project_id)}` });
    meta.createDiv({ text: `👥 Группа: ${this.groupName(req.group_id)}` });
    meta.createDiv({ text: `🔬 Объект: ${this.objectName(req.object_id)}` });
    if (req.ekn) meta.createDiv({ text: `🔢 ЕКН: ${req.ekn}` });
    if (req.external_id) meta.createDiv({ text: `📧 Внешний идентификатор: ${EXTERNAL_ID_PREFIX}${req.external_id}` });
    const obj = this.objects.find(o => o.id === req.object_id);
    const chars = obj?.characteristics as
      { batch_number?: unknown; sample_id?: unknown; target_indicators?: Record<string, string> }
      | undefined;
    if (chars) {
      if (chars.batch_number !== undefined) meta.createDiv({ text: `📦 Номер партии: ${chars.batch_number}` });
      if (chars.sample_id) meta.createDiv({ text: `🏷 Идентификатор образца: ${chars.sample_id}` });
      const chosenTarget = chars.target_indicators?.[String(req.method_id)];
      if (chosenTarget) meta.createDiv({ text: `🎯 Целевой показатель: ${chosenTarget}` });
    }
    meta.createDiv({ text: `⚡ Приоритет: ${this.priorityLabel(req.priority)}` });
    if (req.test_purpose) meta.createDiv({ text: `🎯 Цель испытания: ${this.purposeLabel(req.test_purpose)}` });
    if (req.lab_id > 0) {
      const lab = this.labs.find(l => l.id === req.lab_id);
      meta.createDiv({ text: `🏢 Лаборатория: ${lab ? (lab.name || lab.code) : '—'}` });
    }
    meta.createDiv({ text: `👤 Владелец: ${req.owner_email || '—'}` });
    meta.createDiv({ text: `📅 Создана: ${this.formatDate(req.created_at)}` });
    meta.createDiv({ text: `📅 Обновлена: ${this.formatDate(req.updated_at)}` });
    meta.createDiv({ text: `Статус: ${STATUS_LABELS[req.status] || req.status}` });
    meta.createDiv({ text: `👷 Исполнитель: ${req.assigned_to || 'не назначен'}` });

    // QR для мобильного ввода результатов (2026-08-27) — кодирует номер заявки
    // (тем же текстом, что и подпись под ним), не ссылку: Obsidian mobile не
    // имеет доступа к камере, сканирует внешнее приложение телефона, а номер
    // испытатель вставляет вручную в sbe-lims-mobile.
    const qrBlock = this.bodyEl.createDiv({ cls: 'tn-lims-qr-block tn-lims-mb12' });
    const qrCanvas = qrBlock.createEl('canvas');
    void renderMobileQr(qrCanvas, fullRequestNumber(req));
    qrBlock.createDiv({ cls: 'tn-lims-meta', text: 'QR с номером заявки — для мобильного ввода результатов' });

    if (req.description) {
      this.bodyEl.createDiv({ cls: 'tn-lims-meta tn-lims-mb12' }).createDiv({ text: `📝 ${req.description}` });
    }

    // статус/назначение (Kanban-доска «Очередь лаборатории», 2026-08-24) — то же
    // правило, что при перетаскивании карточки (renderQueueBoard/kanban.go):
    // руководитель — свободно; испытатель — только свою уже назначенную заявку,
    // либо самозабор неназначенной "новой" себе.
    const roster = req.lab_id > 0 ? await this.fetchLabRoster(req.lab_id) : [];
    const myLabRole = this.myRoleIn(roster);
    // lab_admin ИМЕННО этой лабы — тоже руководитель (2026-08-24, делегированные полномочия).
    if (this.canAdmin || myLabRole === 'lab_admin') {
      const statusSelect = this.bodyEl.createEl('select', { cls: 'tn-lims-select tn-lims-mb8' });
      for (const [v, l] of Object.entries(STATUS_LABELS)) statusSelect.createEl('option', { value: v, text: l });
      statusSelect.value = req.status;
      statusSelect.addEventListener('change', () => {
        void this.performKanbanMove(req, statusSelect.value).then(updated => {
          if (updated) void this.renderRequestDetail(updated);
        });
      });

      const testerSelect = this.bodyEl.createEl('select', { cls: 'tn-lims-select tn-lims-mb12' });
      testerSelect.createEl('option', { value: '', text: 'Не назначено' });
      for (const t of this.testersOf(roster)) testerSelect.createEl('option', { value: t.email, text: t.email });
      testerSelect.value = req.assigned_to;
      testerSelect.addEventListener('change', () => {
        void this.performKanbanMove(req, req.status, testerSelect.value).then(updated => {
          if (updated) void this.renderRequestDetail(updated);
        });
      });
    } else if (myLabRole !== '' && req.status === 'new' && req.assigned_to === '') {
      const pickupBtn = this.bodyEl.createEl('button', { text: '📥 Взять в работу', cls: 'tn-btn tn-lims-mb12' });
      pickupBtn.addEventListener('click', () => {
        void this.performKanbanMove(req, 'received', this.myEmail).then(updated => {
          if (updated) void this.renderRequestDetail(updated);
        });
      });
    } else if (myLabRole !== '' && req.assigned_to === this.myEmail && req.status !== 'new' && req.status !== 'completed') {
      const statusSelect = this.bodyEl.createEl('select', { cls: 'tn-lims-select tn-lims-mb8' });
      for (const v of ['received', 'processing', 'completed']) {
        statusSelect.createEl('option', { value: v, text: STATUS_LABELS[v] });
      }
      statusSelect.value = req.status;
      statusSelect.addEventListener('change', () => {
        void this.performKanbanMove(req, statusSelect.value).then(updated => {
          if (updated) void this.renderRequestDetail(updated);
        });
      });
    }

    // Письмо заказчику + журнал отправок (2026-08-28, WP2; очередь — 2026-10-19).
    // Кнопка только ставит отправку в очередь, письмо уходит в фоновом воркере;
    // пока строка pending — кнопка неактивна, журнал опрашивается раз в 3 с.
    // См. lab-service outbound_email.go handleSendRequestEmail.
    if (this.canEdit) {
      const emailDiv = this.bodyEl.createDiv({ cls: 'tn-lims-mb12' });
      const sendEmailBtn = emailDiv.createEl('button', { text: '✉ Отправить письмо', cls: 'tn-btn tn-btn-ghost' });
      const emailStatus = emailDiv.createDiv({ cls: 'tn-lims-meta' });
      const journalEl = emailDiv.createDiv();
      let pollTimer: number | undefined;
      const stopPolling = (): void => {
        if (pollTimer !== undefined) {
          window.clearInterval(pollTimer);
          pollTimer = undefined;
        }
      };
      /** Перерисовывает журнал; true — какая-то отправка ещё в очереди. */
      const redrawJournal = async (): Promise<boolean> => {
        journalEl.empty();
        try {
          const emails = await this.plugin.syncService.listSentEmails(req.id);
          const pending = emails.some(e => e.status === 'pending');
          sendEmailBtn.disabled = pending;
          if (emails.length === 0) return pending;
          const list = journalEl.createDiv({ cls: 'tn-lims-meta' });
          for (const e of emails) {
            const kind = e.recipient_type === 'customer'
              ? 'заказчику'
              : e.recipient_type === 'lpitrack_processing' ? 'в LPITrack (в работу)' : 'в LPITrack';
            const via = e.triggered_by === 'auto' ? 'авто' : 'вручную';
            const st = e.status ?? (e.success ? 'sent' : 'failed');
            const status = st === 'pending'
              ? '⏳ в очереди'
              : st === 'failed'
                ? `❌ ${e.last_error || e.error} (попыток: ${e.attempts})`
                : '✅';
            const when = st === 'pending' ? '' : ` — ${via}, ${new Date(e.sent_at).toLocaleString('ru-RU')}`;
            list.createDiv({ text: `${status} ${kind} (${e.recipient_address})${when}` });
          }
          return pending;
        } catch {
          return false;
        }
      };
      /** Опрос журнала, пока есть pending: не дольше 2 минут и только пока
       * карточка (её элемент) ещё в документе. */
      const startPolling = (): void => {
        stopPolling();
        const started = Date.now();
        pollTimer = window.setInterval(() => {
          if (!emailStatus.isConnected || Date.now() - started > 120_000) {
            stopPolling();
            return;
          }
          void redrawJournal().then(pending => {
            if (!pending) stopPolling();
          });
        }, 3000);
      };
      void redrawJournal();
      sendEmailBtn.addEventListener('click', async () => {
        sendEmailBtn.disabled = true;
        emailStatus.setText('Отправка…');
        try {
          const res = await this.plugin.syncService.sendRequestEmail(req.id);
          emailStatus.setText('');
          if (res.already_queued) new Notice('Эта отправка уже в очереди');
          else if (res.queued) new Notice('Отправка поставлена в очередь');
          else new Notice('Письма отправлять некуда: не задан адрес заказчика или служебный адрес');
          const pending = await redrawJournal();
          if (res.queued || res.already_queued || pending) startPolling();
        } catch (e: unknown) {
          emailStatus.setText('');
          new Notice(`Ошибка: ${errorMessage(e)}`);
          await redrawJournal();
        }
      });
    }

    // История изменений (2026-08-29, WP8) — смена статуса + создание/правка серий
    // результатов, newest-first, без пагинации (см. спеку). Свёрнуто по умолчанию —
    // список грузится только по клику, не на каждый заход в карточку заявки.
    {
      const historyWrap = this.bodyEl.createDiv({ cls: 'tn-lims-mb12' });
      const historyToggle = historyWrap.createEl('button', { text: '📜 История', cls: 'tn-btn tn-btn-ghost' });
      const historyList = historyWrap.createDiv();
      let historyLoaded = false;
      const formatEntry = (e: AuditLogEntry): string => {
        const when = new Date(e.created_at).toLocaleString('ru-RU');
        if (e.kind === 'status') {
          return `${e.who}, ${when} — статус: ${e.old_status} → ${e.new_status}`;
        }
        const action = e.kind === 'result_created' ? 'создана' : 'изменена';
        return `${e.who}, ${when} — серия ${e.series_num} (метод ${e.method_id}): ${action}`;
      };
      const formatValues = (v: Record<string, unknown> | undefined): string => {
        if (!v || Object.keys(v).length === 0) return '(пусто)';
        return Object.entries(v).map(([k, val]) => `${k}=${JSON.stringify(val)}`).join(', ');
      };
      historyToggle.addEventListener('click', () => {
        if (historyLoaded) {
          historyList.style.display = historyList.style.display === 'none' ? '' : 'none';
          return;
        }
        historyLoaded = true;
        historyList.setText('Загрузка…');
        this.plugin.syncService.listAuditLog(req.id).then(entries => {
          historyList.empty();
          if (entries.length === 0) {
            historyList.createDiv({ cls: 'tn-lims-meta', text: 'Пока пусто' });
            return;
          }
          for (const e of entries) {
            const row = historyList.createDiv({ cls: 'tn-lims-meta' });
            row.createSpan({ text: formatEntry(e) });
            if (e.kind !== 'status') {
              const detailsBtn = row.createEl('button', { text: 'подробнее', cls: 'tn-btn tn-btn-ghost' });
              const details = historyList.createDiv({ cls: 'tn-lims-meta' });
              details.style.display = 'none';
              details.createDiv({ text: `До: ${formatValues(e.values_before)}` });
              details.createDiv({ text: `После: ${formatValues(e.values_after)}` });
              detailsBtn.addEventListener('click', () => {
                details.style.display = details.style.display === 'none' ? '' : 'none';
              });
            }
          }
        }).catch((e: unknown) => {
          historyList.setText(`Ошибка: ${errorMessage(e)}`);
        });
      });
    }

    // Журнал Telegram-уведомлений по заявке (2026-10-18) — сворачиваемый,
    // подгружается по клику (как «История»). Видимость — любой, кому видна
    // заявка (серверный requireLabRead).
    {
      const tgWrap = this.bodyEl.createDiv({ cls: 'tn-lims-mb12' });
      const tgToggle = tgWrap.createEl('button', { text: '📨 Telegram', cls: 'tn-btn tn-btn-ghost' });
      const tgList = tgWrap.createDiv();
      let tgLoaded = false;
      const eventLabel = (ev: string): string => (ev === 'completed' ? 'выполнена' : 'создана');
      // superseded — архивная строка: отправка того закрытия состоялась, но
      // заявку закрыли повторно, и сообщение о нынешнем закрытии её заменило.
      // Раньше такой статус не распознавался и показывался как «в очереди»,
      // хотя ничего в очереди не ждало (живой разбор 2026-11-06, заявка 504).
      const statusLabel = (s: string): string =>
        s === 'sent' ? 'отправлено'
          : s === 'failed' ? 'не отправлено'
            : s === 'superseded' ? 'отправлено (заменено повторным закрытием)'
              : 'в очереди';
      tgToggle.addEventListener('click', () => {
        if (tgLoaded) {
          tgList.style.display = tgList.style.display === 'none' ? '' : 'none';
          return;
        }
        tgLoaded = true;
        tgList.setText('Загрузка…');
        this.plugin.syncService.listTelegramLog(req.id).then((entries: TelegramNotifyLogEntry[]) => {
          tgList.empty();
          if (entries.length === 0) {
            tgList.createDiv({ cls: 'tn-lims-meta', text: 'Уведомлений не было' });
            return;
          }
          for (const e of entries) {
            const when = new Date(e.created_at).toLocaleString('ru-RU');
            const err = e.status === 'failed' && e.last_error ? `: ${e.last_error}` : '';
            tgList.createDiv({ cls: 'tn-lims-meta' }).setText(
              `${eventLabel(e.event)} · ${e.chat_id} · ${statusLabel(e.status)}${err} (${when})`,
            );
          }
        }).catch((e: unknown) => {
          tgList.setText(`Ошибка: ${errorMessage(e)}`);
        });
      });
    }

    // результаты по методу заявки (1 заявка = 1 метод, выполняется конкретной лабой
    // из lab_ids метода — зафиксирована на заявке как lab_id, метод мог принадлежать
    // нескольким)
    const methodDiv = this.bodyEl.createDiv({ cls: 'tn-lims-method' });
    const labLabel = this.labs.find(l => l.id === req.lab_id);
    methodDiv.createEl('h4', {
      text: `Метод: ${this.methodName(req.method_id)}${labLabel ? ` · Лаборатория: ${labLabel.name || labLabel.code}` : ''}`,
    });

    // Список серий + правка (2026-08-28, WP3a) — создание серий теперь ТОЛЬКО с
    // мобильного (сканирование QR заявки, см. sbe-lims-mobile); десктоп — просмотр
    // и правка уже введённых данных + удаление. Старая крудая форма
    // «параметр=значение» убрана из UI (код saveResult/эндпоинт не удалялись —
    // можно вернуть кнопку добавления позже, если какой-то лаборатории понадобится).
    if (this.canEdit) {
      const seriesDiv = methodDiv.createDiv();
      await this.renderSeriesList(seriesDiv, req);
    }

    // результаты — краткий вид (блоки метода, вид "ui"), тот же эндпоинт, что
    // и остальные виды вывода, но format=html — не тратим время на DOCX только
    // для предпросмотра в карточке заявки.
    const shortViewDiv = methodDiv.createDiv();
    await this.renderShortView(shortViewDiv, req.id);

    // графики (2026-08-26): жёсткая панель «📈 Графики» мимо системы блоков убрана —
    // графики показываются только через «Краткий вид» выше (renderShortView, блоки
    // с show_in_ui=true, chart_id — авто-блок при открытии конфигуратора метода,
    // см. renderMethodConfigForm). Один источник правды вместо двух параллельных.

    // протокол / выписка / краткий вид — ровно 3 фиксированных вида вывода
    // (2026-08-22, по решению пользователя), каждый — HTML+DOCX тем же эндпоинтом
    // с разным ?template=.
    const protoDiv = this.bodyEl.createDiv({ cls: 'tn-lims-method' });
    protoDiv.createEl('h4', { text: '📄 Документы' });
    const protoRow = protoDiv.createDiv({ cls: 'tn-lims-flex' });
    const kinds: Array<{ kind: PresentationKind; label: string }> = [
      { kind: 'ui', label: 'Краткий вид' },
      { kind: 'excerpt', label: 'Выписка из протокола' },
      { kind: 'protocol', label: 'Полный протокол' },
    ];
    for (const { kind, label } of kinds) {
      const btn = protoRow.createEl('button', { text: label, cls: 'tn-btn tn-btn-primary' });
      btn.addEventListener('click', async () => {
        try {
          const proto = await this.plugin.syncService.getProtocol(req.id, kind);
          this.showHtmlModal(req, proto.html, () =>
            this.downloadDocx(proto.docx_base64, `${kind}_${fullRequestNumber(req).replace(/\//g, '-')}.docx`));
        } catch (e: unknown) {
          new Notice(`Ошибка: ${errorMessage(e)}`);
        }
      });
    }
    // ИИ-отчёт по испытанию (2026-10-16) — DOCX на бланке организации: протокол
    // + аналитические разделы по инструкции метода + приложение со статистикой
    // по аналогичным объектам. Собирается на сервере (при завершении заявки —
    // автоматически и уходит заказчику; здесь — по запросу).
    const reportBtn = protoRow.createEl('button', { text: '📄 ИИ-отчёт', cls: 'tn-btn tn-btn-primary' });
    reportBtn.addEventListener('click', () => {
      void (async () => {
        try {
          new Notice('Формирую отчёт…');
          const b64 = await this.plugin.syncService.getReport(req.id);
          this.downloadDocx(b64, `report_${fullRequestNumber(req).replace(/\//g, '-')}.docx`);
        } catch (e: unknown) {
          new Notice(`Ошибка: ${errorMessage(e)}`);
        }
      })();
    });
  }

  /** Список серий результатов заявки (2026-08-28, WP3a) — просмотр + правка + удаление.
   * Создание серий — только с мобильного (см. комментарий в вызывающем коде). */
  private async renderSeriesList(container: HTMLElement, req: LimsRequest): Promise<void> {
    container.empty();
    container.createEl('h5', { text: 'Серии результатов' });
    let results: MeasurementResult[];
    let mainEquipmentIds: number[] = [];
    let equipmentList: Equipment[] = [];
    try {
      const [allResults, methodEquipment, allEquipment] = await Promise.all([
        this.plugin.syncService.listResults(req.id),
        this.plugin.syncService.listAllMethodEquipment(),
        this.plugin.syncService.listEquipment(),
      ]);
      results = allResults;
      mainEquipmentIds = methodEquipment.filter(l => l.method_id === req.method_id && l.role === 'main').map(l => l.equipment_id);
      equipmentList = allEquipment;
    } catch (e: unknown) {
      container.createDiv({ cls: 'tn-lims-error' }).setText(`Ошибка: ${errorMessage(e)}`);
      return;
    }
    const series = results.filter(r => !r.is_statistical_row).sort((a, b) => a.series_num - b.series_num);
    if (series.length === 0) {
      container.createDiv({ cls: 'tn-lims-meta' }).setText(
        'Серий ещё нет — вводятся с мобильного устройства (сканирование QR заявки).',
      );
      return;
    }
    // Пересчитать (2026-08-29) — ОДНА кнопка на всю заявку, не на каждую серию
    // (прямой запрос пользователя после живого использования: серий может быть
    // много, пересчитывать по одной неудобно). Backend и раньше пересчитывал
    // ВСЕ серии метода заявки при вызове (см. handleCalculateSeries) — просто
    // клиент раньше вызывал его для каждой серии в UI отдельно; передаём номер
    // первой серии — этого достаточно, эндпоинт сам находит метод и находит/
    // пересчитывает остальные.
    const calcAllBtn = container.createEl('button', { text: '🔄 Пересчитать всю заявку', cls: 'tn-btn tn-btn-ghost tn-lims-mb8' });
    calcAllBtn.addEventListener('click', () => {
      void (async () => {
        try {
          await this.plugin.syncService.calculateSeries(req.id, series[0].series_num);
          new Notice('Заявка пересчитана');
          // Перерисовываем ВСЮ карточку заявки (не только список серий) — живая
          // жалоба: пересчитанные агрегированные/классификационные значения
          // видны только в «Кратком виде» (renderShortView) ниже списка серий,
          // отдельный вызов сервера, который renderSeriesList не трогает; без
          // этого пользователю приходилось выходить из заявки и заходить
          // заново, чтобы увидеть результат пересчёта.
          void this.renderRequestDetail(req);
        } catch (e: unknown) {
          new Notice(`Ошибка: ${errorMessage(e)}`);
        }
      })();
    });
    const cfg = this.methodConfigOf(req.method_id);
    for (const s of series) {
      const row = container.createDiv({ cls: 'tn-lims-flex tn-lims-mb8' });
      const summary = Object.entries(s.values).slice(0, 3)
        .map(([k, v]) => `${k}=${Array.isArray(v) ? `${v.length} точек` : String(v)}`).join(', ');
      row.createSpan({ text: `Серия ${s.series_num}${summary ? ' — ' + summary : ''}` });
      // Кто создал/изменил (2026-08-29, WP4) — только факт фиксации, без прав на
      // основе этого поля (решение пользователя — редактировать может любой
      // испытатель/админ лабы); '' у серий, созданных до этой доработки.
      if (s.updated_by) {
        row.createSpan({ cls: 'tn-lims-meta', text: `изменено: ${s.updated_by}` });
      }
      const editHost = container.createDiv();
      const editBtn = row.createEl('button', { text: '✏️ Править', cls: 'tn-btn tn-btn-ghost' });
      editBtn.addEventListener('click', () => {
        editHost.empty();
        this.renderSeriesEditForm(editHost, req, s, cfg, mainEquipmentIds, equipmentList, () => {
          void this.renderSeriesList(container, req);
        });
      });
      const delBtn = row.createEl('button', { text: '🗑', cls: 'tn-btn tn-btn-ghost' });
      delBtn.addEventListener('click', () => {
        void (async () => {
          if (!window.confirm(`Удалить серию ${s.series_num}? Следующие серии будут перенумерованы.`)) return;
          try {
            await this.plugin.syncService.deleteResultSeries(req.id, s.series_num);
            new Notice('Серия удалена');
            void this.renderSeriesList(container, req);
          } catch (e: unknown) {
            new Notice(`Ошибка: ${errorMessage(e)}`);
          }
        })();
      });
    }
  }

  /** Форма правки одной серии (2026-08-28, WP3a) — портированный аналог мобильного
   * renderFormField (тот же принцип дублирования между репозиториями, что и везде в
   * проекте): диспетчер по AttributeDataType, предзаполнение текущими значениями серии. */
  private renderSeriesEditForm(
    container: HTMLElement, req: LimsRequest, series: MeasurementResult, cfg: MethodConfig,
    mainEquipmentIds: number[], equipmentList: Equipment[], onDone: () => void,
  ): void {
    const form = container.createDiv({ cls: 'tn-lims-series-form' });
    const attrById = new Map(cfg.input_parameters.map(a => [a.id, a] as const));
    const fields: OperatorFormField[] = cfg.operator_form.fields.length > 0
      ? cfg.operator_form.fields
      : cfg.input_parameters.map(a => ({ attribute_id: a.id, label: a.name, required: false }));
    const values: Record<string, unknown> = { ...series.values };

    // Таймер (2026-08-28, WP3c ч.2) — тот же виджет, что на мобильном (портированный
    // аналог renderTimerWidget), ДО обычных полей формы.
    // Array.isArray (2026-08-29) — защита от старой формы timer.{capture,log}
    // (до редизайна кнопок-событий) — buttons тогда undefined.
    const timerConfig = cfg.operator_form.timer;
    if (timerConfig && Array.isArray(timerConfig.buttons) && timerConfig.buttons.length > 0) {
      this.renderTimerWidgetDesktop(form, timerConfig, values);
    }

    for (const field of fields) {
      const attr = attrById.get(field.attribute_id);
      if (attr && attr.data_type === 'photo') continue; // вне scope, как и на мобильном
      if (attr && isNonFormAttributeType(attr.data_type)) continue;
      this.renderDesktopResultField(form, field, attr?.data_type || 'text', values, attr?.options);
    }
    // Условная видимость (2026-08-28, WP3c) — стартовое состояние сразу после
    // рендера, живой пересчёт на каждое изменение формы.
    const recomputeVisibility = (): void => { updateFieldVisibilityDesktop(form, fields, values); };
    recomputeVisibility();
    form.addEventListener('input', recomputeVisibility);
    form.addEventListener('change', recomputeVisibility);

    let equipmentSelect: HTMLSelectElement | undefined;
    if (mainEquipmentIds.length > 1) {
      form.createDiv({ cls: 'tn-lims-meta' }).setText('Оборудование:');
      equipmentSelect = form.createEl('select', { cls: 'tn-lims-select tn-lims-mb8' });
      for (const eqId of mainEquipmentIds) {
        const eq = equipmentList.find(e => e.id === eqId);
        equipmentSelect.createEl('option', { attr: { value: String(eqId) }, text: eq ? (eq.code || eq.name) : `#${eqId}` });
      }
      if (series.equipment_id) equipmentSelect.value = String(series.equipment_id);
    }

    const btnRow = form.createDiv({ cls: 'tn-lims-flex' });
    const saveBtn = btnRow.createEl('button', { text: '💾 Сохранить', cls: 'tn-btn tn-btn-primary' });
    const cancelBtn = btnRow.createEl('button', { text: '✖ Отмена', cls: 'tn-btn tn-btn-ghost' });
    cancelBtn.addEventListener('click', () => onDone());
    saveBtn.addEventListener('click', async () => {
      if (equipmentSelect && !equipmentSelect.value) { new Notice('Выберите оборудование'); return; }
      try {
        // Скрытые условной видимостью поля не уходят на сервер (2026-08-28,
        // WP3c) — та же логика, что в мобильном renderResultForm.
        recomputeVisibility();
        const hiddenIds = new Set<string>();
        form.querySelectorAll<HTMLElement>('[data-attribute-id]').forEach((row) => {
          if (row.style.display === 'none' && row.dataset.attributeId) hiddenIds.add(row.dataset.attributeId);
        });
        const submitValues: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(values)) {
          if (!hiddenIds.has(k)) submitValues[k] = v;
        }
        await this.plugin.syncService.saveResult(req.id, {
          method_id: req.method_id,
          inventor_id: series.inventor_id || 0,
          series_num: series.series_num,
          values: submitValues,
          equipment_id: equipmentSelect ? Number(equipmentSelect.value) : series.equipment_id || undefined,
        });
        new Notice('Серия сохранена, расчёт выполнен');
        onDone();
      } catch (e: unknown) {
        new Notice(`Ошибка: ${errorMessage(e)}`);
      }
    });
  }

  /** Таймер формы (2026-08-28, WP3c ч.2; переработано 2026-08-29 по живой
   * жалобе — см. mobile renderTimerWidget за полным описанием) — портированный
   * аналог мобильного. Десктоп — только правка существующей серии (WP3a), нет
   * механизма "dirty"/неявного сохранения при переключении — onDirty не нужен.
   * Состояние таймера — только этот рендер формы, не сохраняется (стартует
   * заново при каждом открытии формы правки). */
  private renderTimerWidgetDesktop(
    form: HTMLElement, timer: NonNullable<MethodOperatorForm['timer']>, values: Record<string, unknown>,
  ): void {
    const wrap = form.createDiv({ cls: 'tn-lims-timer tn-lims-mb8' });
    let elapsedBeforePauseMs = 0;
    let runningSinceMs: number | null = null;
    let intervalId: number | undefined;

    const getElapsedSeconds = (): number => {
      const extra = runningSinceMs !== null ? Date.now() - runningSinceMs : 0;
      return Math.floor((elapsedBeforePauseMs + extra) / 1000);
    };
    const formatMMSS = (totalSeconds: number): string => {
      const m = Math.floor(totalSeconds / 60);
      const s = totalSeconds % 60;
      return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    };

    const display = wrap.createDiv({ cls: 'tn-lims-meta' });
    const redrawDisplay = (): void => { display.setText(formatMMSS(getElapsedSeconds())); };
    redrawDisplay();

    const btnRow = wrap.createDiv({ cls: 'tn-lims-flex' });
    const toggleBtn = btnRow.createEl('button', { text: '▶ Старт', cls: 'tn-btn tn-btn-primary' });
    const stopTicking = (): void => {
      if (intervalId !== undefined) { window.clearInterval(intervalId); intervalId = undefined; }
    };
    const pause = (): void => {
      if (runningSinceMs === null) return;
      elapsedBeforePauseMs += Date.now() - runningSinceMs;
      runningSinceMs = null;
      stopTicking();
      toggleBtn.setText('▶ Старт');
    };
    const start = (): void => {
      if (runningSinceMs !== null) return;
      runningSinceMs = Date.now();
      toggleBtn.setText('⏸ Пауза');
      stopTicking();
      intervalId = window.setInterval(redrawDisplay, 1000);
    };
    toggleBtn.addEventListener('click', () => { (runningSinceMs === null ? start : pause)(); });
    const resetBtn = btnRow.createEl('button', { text: '⟲ Сброс', cls: 'tn-btn tn-btn-ghost' });
    resetBtn.addEventListener('click', () => {
      pause();
      elapsedBeforePauseMs = 0;
      redrawDisplay();
    });

    const syncFieldDisplay = (attributeId: string, value: string): void => {
      const row = form.querySelector<HTMLElement>(`[data-attribute-id="${CSS.escape(attributeId)}"]`);
      const input = row?.querySelector<HTMLInputElement | HTMLSelectElement>('input, select');
      if (input) input.value = value;
    };

    // Лог наблюдений — общий на ВСЕ log-кнопки, тот же формат "N сек - label",
    // что и в протоколе (formatEventLog, lab-service/protocol.go). Правка и
    // удаление отдельной записи (2026-09-28) — только здесь, только на
    // десктопе: список строк с ✎/✖ вместо read-only текста; персистентность —
    // через общую кнопку "💾 Сохранить" формы, отдельного сохранения нет (см.
    // дизайн docs/superpowers/specs/2026-09-28-lims-observation-log-edit-design.md).
    type EventLogEntry = { label: string; seconds: number };
    const logAttributeIds = timer.buttons
      .filter((b): b is typeof b & { action: { kind: 'log'; attributeId: string } } => b.action.kind === 'log')
      .map(b => b.action.attributeId)
      .filter((id, i, arr) => arr.indexOf(id) === i);
    const logPreviewEls = new Map<string, HTMLElement>();
    if (logAttributeIds.length > 0) {
      const logPreviewWrap = wrap.createDiv({ cls: 'tn-lims-meta tn-lims-mt8' });
      for (const attributeId of logAttributeIds) {
        logPreviewEls.set(attributeId, logPreviewWrap.createDiv());
      }
    }
    const getLogEntries = (attributeId: string): EventLogEntry[] =>
      Array.isArray(values[attributeId]) ? values[attributeId] as EventLogEntry[] : [];

    const redrawLogPreview = (attributeId: string): void => {
      const el = logPreviewEls.get(attributeId);
      if (!el) return;
      el.empty();
      const entries = getLogEntries(attributeId);
      entries.forEach((entry, index) => {
        const row = el.createDiv({ cls: 'tn-lims-flex' });
        row.createSpan({ text: `${entry.seconds} сек - ${entry.label}` });
        const editBtn = row.createEl('button', { text: '✎', cls: 'tn-btn tn-btn-ghost' });
        const deleteBtn = row.createEl('button', { text: '✖', cls: 'tn-btn tn-btn-ghost' });
        editBtn.addEventListener('click', () => editLogEntry(attributeId, index, row));
        deleteBtn.addEventListener('click', () => {
          getLogEntries(attributeId).splice(index, 1);
          redrawLogPreview(attributeId);
        });
      });
    };

    const editLogEntry = (attributeId: string, index: number, row: HTMLElement): void => {
      const entries = getLogEntries(attributeId);
      const entry = entries[index];
      if (!entry) return;
      row.empty();
      const labelInput = row.createEl('input', { type: 'text', cls: 'tn-lims-input', value: entry.label });
      const secondsInput = row.createEl('input', { type: 'number', cls: 'tn-lims-input', value: String(entry.seconds) });
      const applyBtn = row.createEl('button', { text: '✓', cls: 'tn-btn tn-btn-primary' });
      const cancelBtn = row.createEl('button', { text: '✖', cls: 'tn-btn tn-btn-ghost' });
      applyBtn.addEventListener('click', () => {
        const newLabel = labelInput.value.trim() || entry.label;
        const parsedSeconds = Number(secondsInput.value);
        const newSeconds = Number.isInteger(parsedSeconds) && parsedSeconds >= 0 ? parsedSeconds : entry.seconds;
        entries[index] = { label: newLabel, seconds: newSeconds };
        entries.sort((a, b) => a.seconds - b.seconds);
        redrawLogPreview(attributeId);
      });
      cancelBtn.addEventListener('click', () => redrawLogPreview(attributeId));
    };

    for (const attributeId of logAttributeIds) redrawLogPreview(attributeId);

    const btnGrid = wrap.createDiv({ cls: 'tn-lims-flex tn-lims-mt8' });
    for (const btn of timer.buttons) {
      const el = btnGrid.createEl('button', { text: btn.label, cls: 'tn-btn tn-btn-primary' });
      el.addEventListener('click', () => {
        const seconds = getElapsedSeconds();
        if (btn.action.kind === 'capture') {
          const { booleanFieldId, secondsFieldId } = btn.action;
          // 'Да' — строка, не JS true: булев атрибут — select с фиксированными
          // вариантами ['Да','Нет'] (WP3c ч.1), не настоящий boolean.
          values[booleanFieldId] = 'Да';
          values[secondsFieldId] = seconds;
          syncFieldDisplay(booleanFieldId, 'Да');
          syncFieldDisplay(secondsFieldId, String(seconds));
          pause(); // "останавливающая эксперимент" — прямая формулировка роадмапа
        } else {
          const { attributeId } = btn.action;
          const entries = getLogEntries(attributeId);
          entries.push({ label: btn.label, seconds });
          values[attributeId] = entries;
          redrawLogPreview(attributeId);
          // Не останавливает таймер — промежуточное наблюдение (см. спеку).
        }
      });
    }
  }

  /** Одно поле формы правки серии — портированный аналог mobile-lims-view.ts
   * renderFormField. "curve" здесь не встречается (только у calibration_attributes,
   * не у input_parameters метода) — не обрабатывается отдельной веткой намеренно. */
  private renderDesktopResultField(
    container: HTMLElement, field: OperatorFormField, dataType: AttributeDataType, values: Record<string, unknown>,
    options?: string[],
  ): void {
    const row = container.createDiv({ cls: 'tn-lims-flex' });
    // Для updateFieldVisibility (2026-08-28, WP3c) — находит обёртку поля по
    // attribute_id, чтобы скрыть/показать по условию другого поля.
    row.dataset.attributeId = field.attribute_id;
    row.createSpan({ text: (field.label || field.attribute_id) + (field.required ? ' *' : '') + ': ', cls: 'tn-lims-meta' });

    // Дефолт (2026-08-28, WP3c) — однократно при рендере, только если значения
    // ещё нет (не перетирает уже сохранённое — эта форма ВСЕГДА правка
    // существующей серии на десктопе, но дефолт может пригодиться, если
    // конкретно это поле раньше не заполнялось).
    if (field.default && values[field.attribute_id] === undefined) {
      if (field.default.kind === 'literal') values[field.attribute_id] = field.default.value;
      else if (field.default.kind === 'today' && dataType === 'date') values[field.attribute_id] = todayLocalDateStringDesktop();
    }

    // select/boolean (2026-08-28, WP3c) — constrained-choice виджет: boolean
    // всегда ['Да','Нет'], select — из MethodAttribute.options.
    if (dataType === 'select' || dataType === 'boolean') {
      const opts = dataType === 'boolean' ? ['Да', 'Нет'] : (options || []);
      const select = row.createEl('select', { cls: 'tn-lims-select' });
      select.createEl('option', { attr: { value: '' }, text: '— выбрать —' });
      for (const o of opts) select.createEl('option', { attr: { value: o }, text: o });
      const existingChoice = values[field.attribute_id];
      if (existingChoice !== undefined) select.value = String(existingChoice);
      select.addEventListener('change', () => {
        if (select.value === '') { delete values[field.attribute_id]; return; }
        values[field.attribute_id] = select.value;
      });
      return;
    }

    const attrs: Record<string, string> = { type: 'text' };
    if (dataType === 'int') { attrs.type = 'number'; attrs.step = '1'; }
    else if (dataType === 'float') { attrs.type = 'number'; attrs.step = 'any'; }
    else if (dataType === 'date') attrs.type = 'date';
    else if (dataType === 'time') attrs.type = 'time';
    const input = row.createEl('input', { attr: attrs, cls: 'tn-lims-input' });
    const existing = values[field.attribute_id];
    if (existing !== undefined) input.value = String(existing);
    input.addEventListener('input', () => {
      const v = input.value;
      if (v === '') { delete values[field.attribute_id]; return; }
      values[field.attribute_id] = (dataType === 'int' || dataType === 'float') ? Number(v) : v;
    });

    // Рекомендуемые значения (2026-08-29) — см. mobile renderFormField за
    // полным описанием: кнопки-подсказки, клик подставляет точный текст, поле
    // остаётся свободным вводом (не select).
    if (field.suggestions && field.suggestions.length > 0) {
      const chipsRow = row.createDiv({ cls: 'tn-lims-flex tn-lims-mt8' });
      for (const suggestion of field.suggestions) {
        const chip = chipsRow.createEl('button', { text: suggestion, cls: 'tn-btn tn-btn-ghost' });
        chip.addEventListener('click', () => {
          input.value = suggestion;
          input.dispatchEvent(new Event('input', { bubbles: true }));
        });
      }
    }
  }

  /** Краткий вид результатов — блоки метода с show_in_ui, отрисованные
   * сервером (protocol.go, kind="ui", format=html — без сборки DOCX). HTML
   * приходит готовым (плейсхолдеры уже резолвлены), клиент просто вставляет
   * его в контейнер — не дублирует рендер форматированного текста на TS. */
  private async renderShortView(container: HTMLElement, requestId: number): Promise<void> {
    try {
      const proto = await this.plugin.syncService.getProtocol(requestId, 'ui', 'html');
      // proto.html — целый документ (свой <style> с глобальными селекторами
      // напр. body{...}) — вставлять его напрямую в живой DOM плагина нельзя
      // (протёк бы на весь Obsidian); берём только содержимое <body>.
      const doc = new DOMParser().parseFromString(proto.html, 'text/html');
      container.empty();
      // .tn-protocol-html (2026-08-24, sbe-core) — серверный <style> сюда не
      // доходит (см. комментарий выше), зеркалим границы/центрирование таблиц
      // отдельным общим классом, чтобы «Краткий вид» выглядел как в модалке.
      container.addClass('tn-protocol-html');
      container.innerHTML = doc.body.innerHTML;
    } catch (e: unknown) {
      container.createDiv({ cls: 'tn-lims-error' }).setText(`Ошибка загрузки результатов: ${errorMessage(e)}`);
    }
  }

  // ---- Справочники ----

  /** Методы: список из кэша (pull); создание + JSON-редактор конфигов + удаление —
   * глобальный admin+, либо lab_admin хотя бы ОДНОЙ из лаб метода (2026-08-24,
   * делегированные полномочия — метод может принадлежать нескольким лабам, для
   * своих lab_admin получает полный доступ, для чужих — только просмотр). */
  private async renderMethods(): Promise<void> {
    this.bodyEl.empty();
    const adminLabIds = this.canAdmin ? null : await this.myAdminLabIds();
    const isAdminOf = (labIds: number[]): boolean =>
      this.canAdmin || (adminLabIds !== null && labIds.some(id => adminLabIds.has(id)));
    if (this.canAdmin || (adminLabIds !== null && adminLabIds.size > 0)) {
      this.renderMethodCreateForm(adminLabIds);
    }
    // Все методы, не только текущей выбранной лабы — метод может принадлежать
    // нескольким (включая внешние), фильтр по this.labId скрывал бы только что
    // созданный метод, если он не привязан к лабе, открытой в переключателе сейчас.
    const methods = this.plugin.methods;
    if (methods.length === 0) {
      this.bodyEl.createDiv({ cls: 'tn-lims-meta tn-lims-p24' }).setText('Методов пока нет.');
      return;
    }
    for (const m of methods) {
      const card = this.bodyEl.createDiv({ cls: 'tn-lims-method' });
      const head = card.createDiv({ cls: 'tn-lims-flex' });
      head.createEl('h4', { text: `${m.code} — ${m.name || 'без названия'}` });
      const labNames = m.lab_ids
        .map(id => this.labs.find(l => l.id === id))
        .filter((l): l is Lab => !!l)
        .map(l => l.name || l.code);
      card.createDiv({ cls: 'tn-lims-meta' }).setText(`Лаборатории: ${labNames.join(', ') || '—'}`);
      if (m.description) {
        card.createDiv({ cls: 'tn-lims-meta' }).setText(m.description);
      }
      if (m.determinable_indicators.length > 0) {
        card.createDiv({ cls: 'tn-lims-meta' }).setText(`Показатели: ${m.determinable_indicators.join(', ')}`);
      }
      if (isAdminOf(m.lab_ids)) {
        const editBtn = head.createEl('button', { text: '✎ Конфиг', cls: 'tn-btn tn-btn-ghost' });
        editBtn.addEventListener('click', () => new MethodConfigModal(this, m.id).open());
        const delBtn = head.createEl('button', { text: '✖ Удалить', cls: 'tn-btn tn-btn-ghost' });
        delBtn.addEventListener('click', async () => {
          if (!window.confirm(`Удалить метод «${m.code}»? Если по нему уже есть заявки, сервер откажет.`)) return;
          try {
            await this.plugin.syncService.deleteMethod(m.id);
            await this.plugin.refreshMethods();
            new Notice('Метод удалён');
            await this.renderMethods();
          } catch (e: unknown) {
            new Notice(`Ошибка: ${errorMessage(e)}`);
          }
        });
      }
    }
  }

  /** Чекбоксы выбора лабораторий метода (принадлежит нескольким — 2026-08-19).
   * Возвращает функцию, читающую текущий выбор в момент сохранения. */
  private renderLabCheckboxes(container: HTMLElement, selected: number[], labs: Lab[] = this.labs): () => number[] {
    const boxes: Array<{ id: number; el: HTMLInputElement }> = [];
    for (const lab of labs) {
      const row = container.createDiv({ cls: 'tn-lims-flex' });
      const cb = row.createEl('input', { attr: { type: 'checkbox' } });
      cb.checked = selected.includes(lab.id);
      row.createSpan({ text: lab.name || lab.code });
      boxes.push({ id: lab.id, el: cb });
    }
    return () => boxes.filter(b => b.el.checked).map(b => b.id);
  }

  /** Сворачиваемая секция (2026-08-26, конфигуратор метода — перегружен 8 блоками
   * подряд): заголовок-переключатель (шеврон) + тело, свёрнуто по умолчанию.
   * Без onFirstOpen — тело рендерится СРАЗУ (только визуально скрыто), как нужно
   * конфигуратору метода: редакторы атрибутов/правил держат замыкания
   * (redrawAttrs/redrawRules/...), которые должны существовать с первого рендера
   * формы, а не только после раскрытия. С onFirstOpen (карточки оборудования —
   * не грузить калибровки/документы/методы для ВСЕХ карточек сразу при открытии
   * вкладки) — тот же ленивый паттерн, что в sbe-apstore settings-tab: тело
   * заполняется один раз, при первом раскрытии.
   * Возвращает body — вызывающий код (без onFirstOpen) создаёт содержимое сразу в
   * нём вместо родительского контейнера. */
  private renderCollapsibleSection(
    parent: HTMLElement, title: string, onFirstOpen?: (body: HTMLElement) => void,
    opts?: { initialOpen?: boolean; onToggle?: (open: boolean) => void },
  ): HTMLElement {
    const head = parent.createDiv({ cls: 'tn-lims-section-head', attr: { role: 'button', tabindex: '0' } });
    const chevron = head.createSpan({ cls: 'tn-lims-section-chevron', text: '▸' });
    head.createSpan({ text: title });
    const body = parent.createDiv({ cls: 'tn-lims-section-body collapsed' });
    let open = false;
    let rendered = !onFirstOpen;
    const setOpen = (value: boolean): void => {
      open = value;
      body.toggleClass('collapsed', !open);
      chevron.setText(open ? '▾' : '▸');
      if (open && !rendered && onFirstOpen) {
        rendered = true;
        onFirstOpen(body);
      }
      opts?.onToggle?.(open);
    };
    head.addEventListener('click', () => setOpen(!open));
    head.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); setOpen(!open); }
    });
    if (opts?.initialOpen) setOpen(true);
    return body;
  }

  /** Форма создания метода — глобальный admin+, либо lab_admin (список лабораторий
   * ограничен своими, 2026-08-24 — не даёт даже попытаться привязать метод к чужой
   * лабе, хотя сервер и так это отклонит). Лаборатории — чекбоксы (метод может
   * принадлежать нескольким), из уже загруженного списка лабораторий. */
  private renderMethodCreateForm(adminLabIds: Set<number> | null): void {
    const form = this.bodyEl.createDiv({ cls: 'tn-lims-series-form' });
    const row = form.createDiv({ cls: 'tn-lims-flex' });
    const code = row.createEl('input', { attr: { type: 'text', placeholder: 'Код метода' }, cls: 'tn-lims-input' });
    const name = row.createEl('input', { attr: { type: 'text', placeholder: 'Название' }, cls: 'tn-lims-input' });
    const description = row.createEl('input', { attr: { type: 'text', placeholder: 'Описание' }, cls: 'tn-lims-input' });
    const indicators = row.createEl('input', {
      attr: { type: 'text', placeholder: 'Показатели по убыванию, напр. Г1, Г2, Г3, Г4' },
      cls: 'tn-lims-input',
    });
    form.createDiv({ cls: 'tn-lims-meta' }).setText(
      'Порядок ввода показателей задаёт ранг: первый считается «выше»/«больше» остальных ' +
      '(Г1, Г2, Г3, Г4 → Г1 > Г2 > Г3 > Г4) — используется в правилах классификации и формулах min_grade/max_grade.',
    );
    form.createDiv({ cls: 'tn-lims-meta' }).setText('Лаборатории (метод может принадлежать нескольким):');
    const availableLabs = adminLabIds === null ? this.labs : this.labs.filter(l => adminLabIds.has(l.id));
    const getLabIDs = this.renderLabCheckboxes(form, [], availableLabs);
    const addBtn = form.createEl('button', { text: '➕ Добавить метод', cls: 'tn-btn tn-btn-primary' });
    addBtn.addEventListener('click', async () => {
      const labIDs = getLabIDs();
      if (!code.value.trim() || labIDs.length === 0) { new Notice('Укажите код метода и хотя бы одну лабораторию'); return; }
      try {
        await this.plugin.syncService.createMethod({
          code: code.value.trim(),
          name: name.value.trim(),
          lab_ids: labIDs,
          description: description.value.trim() || undefined,
          determinable_indicators: indicators.value.split(',').map(s => s.trim()).filter(Boolean),
        });
        await this.plugin.refreshMethods();
        new Notice('Метод создан');
        await this.renderMethods();
      } catch (e: unknown) {
        new Notice(`Ошибка: ${errorMessage(e)}`);
      }
    });
  }

  /** Конфигуратор метода (admin): атрибуты (input_parameters) + правила
   * классификации — структурные редакторы; chart_configs — пока JSON-текстареа
   * (WYSIWYG-конструктор — отдельная фаза); formulas вычисляется сервером из
   * атрибутов при каждом сохранении (deriveFormulasFromAttributes, lab-service) —
   * здесь только просмотр, редактирование напрямую не имеет смысла.
   *
   * Возвращает {isDirty, save} — используется MethodConfigModal.close() для
   * защиты от потери несохранённых правок при случайном закрытии окна. */
  renderMethodConfigForm(container: HTMLElement, methodId: number): MethodConfigHandle {
    const cfg = this.methodConfigOf(methodId);
    const method = this.plugin.methods.find(m => m.id === methodId);
    const determinableIndicators: string[] = [...(method?.determinable_indicators || [])];
    // Форвард-объявления: редакторы атрибутов/правил читают determinableIndicators
    // для списков-опций показателя — при редактировании показателей (см. ниже)
    // их нужно перерисовать вместе со списком показателей.
    // redrawBlocks/redrawOperatorForm форвард-объявлены здесь по той же причине,
    // что и redrawAttrs/redrawRules — их сборки предикатов "какой атрибут можно
    // выбрать" построены на момент рендера, а не лениво; без пересборки после
    // любого изменения attrs новый/переименованный атрибут был бы недоступен в
    // правилах классификации/представлении/форме испытателя до закрытия и
    // повторного открытия конфигуратора (прямая жалоба пользователя, 2026-08-23).
    let redrawAttrs: () => void = () => {};
    let redrawRules: () => void = () => {};
    let redrawBlocks: () => void = () => {};
    let redrawOperatorForm: () => void = () => {};
    const form = container.createDiv({ cls: 'tn-lims-series-form' });

    form.createDiv({ cls: 'tn-lims-meta' }).setText('Описание:');
    const description = form.createEl('input', { attr: { type: 'text', placeholder: 'Описание' }, cls: 'tn-lims-input' });
    description.value = method?.description || '';
    form.createDiv({ cls: 'tn-lims-meta' }).setText('Лаборатории (метод может принадлежать нескольким):');
    const getLabIDs = this.renderLabCheckboxes(form, method?.lab_ids || []);

    // ---- Инструкция ИИ по отчёту (2026-10-16) ----
    // По ней ИИ пишет аналитические разделы отчёта по испытанию; сам отчёт —
    // протокол + эти разделы + приложение со статистикой по аналогичным
    // объектам — формируется автоматически при завершении заявки, вкладывается
    // в письмо заказчику и доступен кнопкой «📄 ИИ-отчёт» в карточке заявки.
    // Пусто — отчёт собирается без ИИ-разделов.
    const reportBody = this.renderCollapsibleSection(form, 'Инструкция по отчёту (для ИИ)');
    reportBody.createDiv({ cls: 'tn-lims-meta' }).setText(
      'Опишите, что и как ИИ должен отразить в отчёте по испытанию (структура, разделы, ' +
      'на что обратить внимание). Отчёт формируется автоматически при завершении заявки и ' +
      'вкладывается в письмо заказчику; в карточке заявки доступен кнопкой «📄 ИИ-отчёт». ' +
      'Пусто — отчёт без ИИ-разделов (протокол + приложение со статистикой).',
    );
    const reportInstruction = reportBody.createEl('textarea', { cls: 'tn-lims-input' });
    reportInstruction.rows = 6;
    reportInstruction.value = method?.report_instruction || '';

    // ---- Показатели метода (determinable_indicators) — порядок = ранг ----
    const indicatorsBody = this.renderCollapsibleSection(form, 'Показатели метода');
    indicatorsBody.createDiv({ cls: 'tn-lims-meta' }).setText(
      'Порядок задаёт ранг: первый показатель считается «выше»/«больше» остальных ' +
      '(напр. Г1, Г2, Г3, Г4 → Г1 > Г2 > Г3 > Г4) — используется в правилах ' +
      'классификации и в min_grade/max_grade. Если ошиблись при создании метода — ' +
      'поправьте порядок здесь стрелками.',
    );
    const indicatorsListEl = indicatorsBody.createDiv();
    let redrawIndicators: () => void;
    redrawIndicators = () => {
      indicatorsListEl.empty();
      determinableIndicators.forEach((val, i) => {
        const row = indicatorsListEl.createDiv({ cls: 'tn-lims-flex' });
        const upBtn = row.createEl('button', { text: '▲', cls: 'tn-btn tn-btn-ghost' });
        upBtn.disabled = i === 0;
        upBtn.addEventListener('click', () => {
          [determinableIndicators[i - 1], determinableIndicators[i]] = [determinableIndicators[i], determinableIndicators[i - 1]];
          redrawIndicators(); redrawAttrs(); redrawRules();
        });
        const downBtn = row.createEl('button', { text: '▼', cls: 'tn-btn tn-btn-ghost' });
        downBtn.disabled = i === determinableIndicators.length - 1;
        downBtn.addEventListener('click', () => {
          [determinableIndicators[i], determinableIndicators[i + 1]] = [determinableIndicators[i + 1], determinableIndicators[i]];
          redrawIndicators(); redrawAttrs(); redrawRules();
        });
        const valInput = row.createEl('input', { attr: { type: 'text', placeholder: 'показатель' }, cls: 'tn-lims-input' });
        valInput.value = val;
        valInput.addEventListener('change', () => {
          determinableIndicators[i] = valInput.value.trim();
          redrawAttrs(); redrawRules();
        });
        const delBtn = row.createEl('button', { text: '✖', cls: 'tn-btn tn-btn-ghost' });
        delBtn.addEventListener('click', () => {
          determinableIndicators.splice(i, 1);
          redrawIndicators(); redrawAttrs(); redrawRules();
        });
      });
    };
    redrawIndicators();
    const addIndicatorBtn = indicatorsBody.createEl('button', { text: '➕ Показатель', cls: 'tn-btn tn-btn-ghost' });
    addIndicatorBtn.addEventListener('click', () => {
      determinableIndicators.push('');
      redrawIndicators();
    });

    // ---- Импорт из стандарта (ИИ-черновик атрибутов/правил/представления) ----
    // ---- Загрузка атрибутов из JSON (без ИИ — готовый список) ----
    // DOM-элементы создаются здесь (чтобы блоки были визуально первыми), обработчики
    // click навешиваются ниже — после того, как attrs/rules/presentationFields и
    // их redraw-замыкания уже объявлены (нужны обработчикам).
    const importBody = this.renderCollapsibleSection(form, '📄 Импортировать из стандарта (ИИ)');
    const importRow = importBody.createDiv({ cls: 'tn-lims-flex' });
    const importFileInput = importRow.createEl('input', { attr: { type: 'file', accept: '.rtf,.txt' } });
    const importBtn = importRow.createEl('button', { text: '🤖 Сформировать проект', cls: 'tn-btn tn-btn-ghost' });

    const jsonImportBody = this.renderCollapsibleSection(form, '📋 Загрузить атрибуты из JSON');
    const jsonImportArea = jsonImportBody.createEl('textarea', {
      attr: { placeholder: 'Вставьте JSON-массив атрибутов (или объект с полем attributes/input_parameters)' },
      cls: 'tn-lims-input',
    });
    jsonImportArea.rows = 4;
    const jsonImportBtn = jsonImportBody.createEl('button', { text: '⬆ Загрузить', cls: 'tn-btn tn-btn-ghost' });

    // ---- Блок 1: атрибуты метода ----
    const attrs: MethodAttribute[] = cfg.input_parameters.map(a => ({ ...a }));
    const attrsBody = this.renderCollapsibleSection(form, 'Атрибуты метода');
    // Справка "Системные атрибуты" (2026-08-23) — по прямому решению пользователя:
    // испытатель/даты/условия среды общие для ЛЮБОГО метода, заводить их отдельным
    // атрибутом на каждом методе не нужно — часть известна из заявки, часть
    // заполняет форма испытателя, и все доступны как плейсхолдер в блочном
    // редакторе представления И автоматически показываются в форме для
    // испытателя (см. renderOperatorFormPreview).
    // Один каталог на три поверхности — SYSTEM_PLACEHOLDERS (block-editor.ts).
    const systemHint = attrsBody.createDiv({ cls: 'tn-lims-meta tn-lims-mb8' });
    systemHint.createSpan({
      text: 'Системные данные (партия, материал, испытатель, даты, условия среды и т.п.) ' +
        'не нужно заводить отдельным атрибутом метода — они известны из заявки или ' +
        'вводятся формой испытателя: ',
    });
    systemHint.createSpan({ text: SYSTEM_PLACEHOLDERS.map(s => s.label).join(', ') + '.' });
    const attrsListEl = attrsBody.createDiv();
    // onChange у строки атрибута дополнительно обновляет правила/представление/
    // форму испытателя — их выпадающие списки атрибутов собираются при рендере,
    // не лениво, поэтому переименование/добавление/удаление атрибута иначе не
    // видно там до перезакрытия конфигуратора.
    const onAttrsChanged = (): void => { redrawAttrs(); redrawRules(); redrawBlocks(); redrawOperatorForm(); };
    redrawAttrs = () => {
      attrsListEl.empty();
      this.renderAttributeRows(attrsListEl, attrs, methodId, determinableIndicators, onAttrsChanged);
    };
    redrawAttrs();
    const addAttrBtn = attrsBody.createEl('button', { text: '➕ Добавить атрибут', cls: 'tn-btn tn-btn-ghost' });
    addAttrBtn.addEventListener('click', () => {
      attrs.push({ id: '', name: '', data_type: 'text', fill_method: 'manual', level: 'experiment' });
      onAttrsChanged();
    });

    // ---- Блок 2: правила классификации ----
    // branches/subjects/grade/clauses/compare_to могут отсутствовать или быть
    // некорректными у правил, сохранённых до текущей модели (v1/v2 этой же
    // сессии) — без этой нормализации renderBranchRows/renderSubjectRows падают
    // на .forEach/.trim() у undefined и всё окно конфигуратора не открывается
    // ни для одного метода (см. баг у метода "ГВ", 2026-08-23).
    const rules: ClassificationRule[] = cfg.classification.map(r => ({
      ...r,
      branches: (r.branches || []).map(b => ({
        ...b,
        grade: b.grade || '',
        clauses: (b.clauses || []).map(c => ({
          ...c,
          compare_to: c.compare_to && c.compare_to.kind ? c.compare_to : { kind: 'literal', value: '' },
        })),
      })),
      subjects: r.subjects || [],
    }));
    const rulesBody = this.renderCollapsibleSection(form, 'Правила классификации');
    const rulesListEl = rulesBody.createDiv();
    redrawRules = () => {
      rulesListEl.empty();
      this.renderClassificationRows(rulesListEl, rules, attrs, determinableIndicators, () => redrawRules());
    };
    redrawRules();
    const addRuleBtn = rulesBody.createEl('button', { text: '➕ Добавить правило', cls: 'tn-btn tn-btn-ghost' });
    addRuleBtn.addEventListener('click', () => {
      rules.push({ branches: [], subjects: [] });
      redrawRules();
    });

    // formulas — вычисляется сервером, только просмотр
    rulesBody.createDiv({ cls: 'tn-lims-meta' }).setText('formulas (вычисляется сервером из атрибутов — только просмотр):');
    const formulasPreview = rulesBody.createEl('pre', { cls: 'tn-lims-input' });
    formulasPreview.setText(JSON.stringify(cfg.formulas, null, 2));

    // ---- Блок 3а: графики (chart_configs) — структурный редактор. Идёт ПЕРЕД
    // представлением (2026-08-22), т.к. секции представления теперь могут
    // ссылаться на уже настроенные здесь графики. ----
    // Нормализация на случай конфигов, сохранённых старым raw-JSON textarea
    // (до блока 3) без части полей — иначе редактор упал бы на .map(undefined).
    const charts: ChartConfig[] = cfg.chart_configs.map((c, i) => ({
      id: c.id || `chart_${i}`,
      title: c.title,
      chart_type: c.chart_type === 'scatter' || c.chart_type === 'bar' ? c.chart_type : 'line',
      // kind/timeseries_series/y2_label (2026-08-24) — до этого фикса редактор их не
      // знал и терял при пересохранении (см. AGENTS.md "график по датчику" — реальный
      // инцидент, ДВАЖДЫ: сперва с source_param/channels, потом при переходе на
      // timeseries_series — пока фронтенд не обновлён вслед за форматом на сервере,
      // любое открытие+сохранение конфигуратора стирает поля, которых типы/редактор
      // ещё не знают). Сохраняем при чтении, чтобы дальше не терять.
      kind: c.kind === 'timeseries' ? 'timeseries' : undefined,
      x_column: c.x_column,
      x_label: c.x_label,
      y_label: c.y_label,
      y2_label: c.y2_label,
      // настройка шкалы делений (2026-08-24) — тот же риск потери полей при
      // пересохранении, что и выше; сохраняем при чтении сразу же вместе с
      // добавлением полей в редактор (один коммит/сессия, см. AGENTS.md).
      x_axis_min: typeof c.x_axis_min === 'number' ? c.x_axis_min : undefined,
      x_axis_step: typeof c.x_axis_step === 'number' ? c.x_axis_step : undefined,
      y_axis_min: typeof c.y_axis_min === 'number' ? c.y_axis_min : undefined,
      y_axis_step: typeof c.y_axis_step === 'number' ? c.y_axis_step : undefined,
      y2_axis_min: typeof c.y2_axis_min === 'number' ? c.y2_axis_min : undefined,
      y2_axis_step: typeof c.y2_axis_step === 'number' ? c.y2_axis_step : undefined,
      series_config: Array.isArray(c.series_config) ? c.series_config.map(s => ({ ...s })) : [],
      timeseries_series: Array.isArray(c.timeseries_series)
        ? c.timeseries_series
          .filter((s): s is TimeseriesSeriesConfig => !!s && typeof s.source_param === 'string' && typeof s.channel === 'string')
          .map(s => ({ ...s }))
        : undefined,
    }));
    const chartsBody = this.renderCollapsibleSection(form, 'Графики');
    const chartsListEl = chartsBody.createDiv();
    let redrawCharts: () => void;
    redrawCharts = () => {
      chartsListEl.empty();
      this.renderChartRows(chartsListEl, charts, attrs, () => redrawCharts());
    };
    redrawCharts();
    const addChartBtn = chartsBody.createEl('button', { text: '➕ Добавить график', cls: 'tn-btn tn-btn-ghost' });
    addChartBtn.addEventListener('click', () => {
      charts.push({ id: `chart_${Date.now()}`, chart_type: 'line', series_config: [] });
      redrawCharts();
    });

    // ---- Блок 3б: представление данных — блоки форматированного текста
    // (2026-08-23, визуальный редактор с плейсхолдерами — заменил секции
    // полей от 2026-08-22, отвергнутые пользователем как неподходящая модель
    // для документа с реквизитами/описаниями/юридическим футером). Виды
    // вывода (Кратко/Выписка/Протокол, 2026-09-04 + Справка) — по решению
    // пользователя простые галочки на каждом блоке, без отдельного списка
    // шаблонов. ----
    // Атрибуты калибровки метода (2026-12-10) — нужны конструктору таблиц
    // «Список оборудования»/«Список средств измерения» (колонки calibration.attr.*).
    // Объявлены ДО блока представления, т.к. редактор блоков читает их сразу.
    const calibrationAttrs: CalibrationAttribute[] = cfg.calibration_attributes.map(a => ({ ...a }));
    const blocks: DocumentBlock[] = cfg.presentation.blocks.map(b => ({ ...b, content: b.content.map(n => ({ ...n })) }));
    // Авто-блоки графиков (2026-08-26, прямой запрос пользователя): раньше графики
    // показывались в карточке заявки отдельной жёсткой панелью мимо системы блоков
    // (без возможности скрыть/показать по видам вывода). Теперь каждый chart_config
    // без своего блока (по chart_id) сразу получает блок здесь, в памяти — админ
    // видит его в списке представления и решает, показывать/скрывать/окружить
    // текстом; ничего не уходит на сервер, пока не нажата «Сохранить».
    for (const chart of charts) {
      if (blocks.some(b => b.chart_id === chart.id)) continue;
      blocks.push({
        id: `chart_${chart.id}`,
        title: chart.title || chart.id,
        content: [],
        chart_id: chart.id,
        show_in_ui: true,
        show_in_excerpt: false,
        show_in_protocol: true,
        show_in_help: false,
      });
    }
    const presentationBody = this.renderCollapsibleSection(form, 'Представление данных (короткий вид / выписка / протокол)');
    presentationBody.createDiv({ cls: 'tn-lims-meta' }).setText(
      'Блоки — форматированный текст с плейсхолдерами (системными — партия/материал/ЕКН и ' +
      'т.п., атрибутами метода). Динамические данные (несколько серий) — только в таблице; ' +
      'вне таблицы атрибут эксперимента сворачивается до одного значения (среднее/мин/макс/ ' +
      'первая/последняя серия). Галочки на каждом блоке — в каком из видов вывода он показывается ' +
      '(Справка — содержимое подсказки над "Не соответствует" в веб-портале).',
    );
    const blocksListEl = presentationBody.createDiv();
    redrawBlocks = () => {
      blocksListEl.empty();
      this.renderBlocksList(blocksListEl, blocks, attrs, charts, calibrationAttrs);
    };
    redrawBlocks();
    const addBlockBtn = presentationBody.createEl('button', { text: '➕ Добавить блок', cls: 'tn-btn tn-btn-ghost' });
    addBlockBtn.addEventListener('click', () => {
      blocks.push({ id: `blk_${Date.now()}`, title: 'Новый блок', content: [], show_in_ui: true, show_in_excerpt: false, show_in_protocol: true, show_in_help: false });
      redrawBlocks();
    });
    // Копирование блока из другого метода (2026-08-27, прямой запрос пользователя —
    // после того как жёсткий заголовок "Метод: ..." убрали из протокола/выписки/
    // короткого вида без миграции, у методов нет общих блоков автоматически;
    // копирование — способ быстро завести одинаковый блок сразу в нескольких
    // методах, а не набирать текст заново). Глубокая копия с НОВЫМ id — совпадение
    // id с уже существующим блоком текущего метода не допускается.
    const copyBlockBtn = presentationBody.createEl('button', {
      text: '📋 Скопировать блок из другого метода', cls: 'tn-btn tn-btn-ghost',
    });
    copyBlockBtn.addEventListener('click', (ev) => {
      const otherMethods = this.plugin.methods.filter(m => m.id !== methodId && m.presentation.blocks.length > 0);
      if (otherMethods.length === 0) { new Notice('У других методов нет блоков представления для копирования'); return; }
      const methodMenu = new Menu();
      for (const m of otherMethods) {
        methodMenu.addItem(item => item.setTitle(`${m.code}${m.name ? ' — ' + m.name : ''}`).onClick((evt: MouseEvent | KeyboardEvent) => {
          const blockMenu = new Menu();
          for (const b of m.presentation.blocks) {
            blockMenu.addItem(item2 => item2.setTitle(b.title || b.id).onClick(() => {
              const clone = JSON.parse(JSON.stringify(b)) as DocumentBlock;
              clone.id = `blk_${Date.now()}`;
              blocks.push(clone);
              redrawBlocks();
              new Notice(`Блок «${clone.title || clone.id}» скопирован из ${m.code}`);
            }));
          }
          blockMenu.showAtMouseEvent(evt instanceof MouseEvent ? evt : ev);
        }));
      }
      methodMenu.showAtMouseEvent(ev);
    });

    importBtn.addEventListener('click', async () => {
      const file = importFileInput.files?.[0];
      if (!file) { new Notice('Выберите файл стандарта (.rtf или .txt)'); return; }
      if ((attrs.length > 0 || rules.length > 0) && !window.confirm(
        'Заменить текущие атрибуты и правила проектом от ИИ? Ничего не сохранится, пока вы не нажмёте «Сохранить».',
      )) {
        return;
      }
      importBtn.disabled = true;
      try {
        const buf = await file.arrayBuffer();
        const standardText = extractStandardText(buf, file.name);
        // атрибуты ДРУГИХ методов — для переиспользования по смыслу, не самоцитирование
        const existingAttributes = this.collectExistingAttributeSummaries(methodId, []);
        const draft = await this.plugin.llmAssist.draftAttributesAndClassification(standardText, existingAttributes);
        attrs.splice(0, attrs.length, ...(Array.isArray(draft.attributes) ? draft.attributes : []));
        rules.splice(0, rules.length, ...(Array.isArray(draft.classification) ? draft.classification : []));
        if (attrs.length === 0) {
          new Notice('ИИ не смог сформировать ни одного атрибута из этого файла — проверьте, что это текстовый .rtf/.txt со стандартом, и что модель LLM настроена в настройках плагина');
          return;
        }
        // Представление (блоки форматированного текста) ИИ не черновит —
        // пользователь строит блоки протокола вручную в редакторе ниже.
        onAttrsChanged();
        new Notice('Проект сформирован — проверьте, особенно значения с пометкой «ТРЕБУЕТ ПРОВЕРКИ», перед сохранением');
      } catch (e: unknown) {
        // без явного console.error ошибка была видна только в Notice (текст без
        // стека) — обнаружено при живой отладке "объект не итерабельный": Notice
        // не даёт понять, где именно бросило исключение.
        console.error('ЛИМС: ошибка импорта из стандарта:', e);
        new Notice(`Ошибка формирования проекта: ${errorMessage(e)}`);
      } finally {
        importBtn.disabled = false;
      }
    });

    jsonImportBtn.addEventListener('click', () => {
      const text = jsonImportArea.value.trim();
      if (!text) { new Notice('Вставьте JSON с атрибутами в поле выше'); return; }
      if (attrs.length > 0 && !window.confirm(
        'Заменить текущие атрибуты вставленным JSON? Ничего не сохранится, пока вы не нажмёте «Сохранить».',
      )) {
        return;
      }
      try {
        const parsed = JSON.parse(text) as unknown;
        const rawList = this.extractAttributeArray(parsed);
        if (!rawList) {
          new Notice('Не нашёл массив атрибутов (ожидается JSON-массив или объект с полем attributes/input_parameters)');
          return;
        }
        const { attributes } = sanitizeAttributesWithRename(rawList);
        if (attributes.length === 0) {
          new Notice('Не нашлось ни одного распознанного атрибута (у каждого нужно как минимум "name")');
          return;
        }
        attrs.splice(0, attrs.length, ...attributes);
        onAttrsChanged();
        jsonImportArea.value = '';
        new Notice(`Загружено атрибутов: ${attributes.length} — проверьте перед сохранением`);
      } catch (e: unknown) {
        console.error('ЛИМС: ошибка загрузки атрибутов из JSON:', e);
        new Notice(`Ошибка загрузки JSON: ${errorMessage(e)}`);
      }
    });

    // ---- Блок 3в: форма для испытателя — конструктор схемы; реальный ввод —
    // мобильный плагин sbe-lims-mobile (с 2026-08-27, v0.1.0). Поля — атрибуты
    // метода И/ИЛИ системные (дата эксперимента/поступления материала/протокола,
    // температура/давление/влажность воздуха) — раньше системные считались
    // "подставляются сами" без права выбора, теперь явно добавляются сюда: без
    // этого мобильной форме неоткуда взять их название/тип, а серверу — куда их
    // сохранить (см. sbe-lims/AGENTS.md, "системные атрибуты формы испытателя"). ----
    const operatorFormFields: OperatorFormField[] = cfg.operator_form.fields
      .filter(f => attrs.some(a => a.id === f.attribute_id) || OPERATOR_FORM_SYSTEM_FIELDS.some(s => s.id === f.attribute_id))
      .map(f => ({ ...f }));
    // Таймер (2026-08-28, WP3c ч.2) — отдельное от operatorFormFields состояние,
    // см. redrawTimerConfig ниже и сборку operator_form в buildPatch.
    // Array.isArray (2026-08-29) — защита от старой формы timer.{capture,log}
    // (до редизайна кнопок-событий) — buttons тогда undefined, старую конфигурацию
    // просто не переносим (админ настроит кнопки заново через новый редактор).
    let timerConfig: MethodOperatorForm['timer'] = cfg.operator_form.timer && Array.isArray(cfg.operator_form.timer.buttons)
      ? { buttons: cfg.operator_form.timer.buttons.map(b => ({ label: b.label, action: { ...b.action } })) }
      : undefined;
    // Группы полей (2026-09-11) — такая же локальная копия, как поля: правки
    // уходят в метод только при сохранении (buildPatch). Записи без id или
    // названия отбрасываем сразу — ссылаться на них всё равно нечем.
    const operatorFormGroups: OperatorFormGroup[] = (cfg.operator_form.groups || [])
      .filter(g => g.id && g.title)
      .map(g => ({
        ...g,
        visibility: g.visibility
          ? { logic: g.visibility.logic, conditions: g.visibility.conditions.map(c => ({ ...c })) }
          : undefined,
      }));
    const operatorFormBody = this.renderCollapsibleSection(form, 'Форма для испытателя (данные эксперимента)');
    operatorFormBody.createDiv({ cls: 'tn-lims-meta' }).setText(
      'Какие поля испытатель заполняет при эксперименте (мобильный ввод — ЛИМС Мобайл): ' +
      'атрибуты метода и/или системные (даты, температура/давление/влажность воздуха).',
    );
    const operatorFormGroupsEl = operatorFormBody.createDiv();
    const operatorFormListEl = operatorFormBody.createDiv();
    const operatorFormPreviewEl = operatorFormBody.createDiv();
    redrawOperatorForm = () => {
      operatorFormGroupsEl.empty();
      this.renderOperatorFormGroups(operatorFormGroupsEl, operatorFormGroups, operatorFormFields, () => redrawOperatorForm());
      operatorFormListEl.empty();
      this.renderOperatorFormRows(
        operatorFormListEl, operatorFormFields, attrs, operatorFormGroups, () => redrawOperatorForm(),
      );
      this.renderOperatorFormPreview(operatorFormPreviewEl, operatorFormFields, attrs, operatorFormGroups);
    };
    redrawOperatorForm();
    const addOperatorFieldBtn = operatorFormBody.createEl('button', { text: '➕ Поле формы', cls: 'tn-btn tn-btn-ghost' });
    addOperatorFieldBtn.addEventListener('click', (ev) => {
      const menu = new Menu();
      let any = false;
      // Не более одного "Хэш прибора" на форму (2026-09-05) — одна форма
      // испытателя соответствует одному прибору; уже добавленный такой
      // атрибут просто не предлагается повторно (та же дисциплина, что и
      // общий запрет дублировать любой атрибут чуть ниже).
      const hasInstrumentHash = operatorFormFields.some(
        f => attrs.find(a => a.id === f.attribute_id)?.data_type === 'instrument_hash',
      );
      for (const a of attrs.filter(a => a.id && !operatorFormFields.some(f => f.attribute_id === a.id)
        && !isNonFormAttributeType(a.data_type)
        && (a.data_type !== 'instrument_hash' || !hasInstrumentHash))) {
        any = true;
        menu.addItem(item => item.setTitle(a.name || a.id).onClick(() => {
          operatorFormFields.push({ attribute_id: a.id, required: false });
          redrawOperatorForm();
        }));
      }
      const freeSystem = OPERATOR_FORM_SYSTEM_FIELDS.filter(s => !operatorFormFields.some(f => f.attribute_id === s.id));
      if (freeSystem.length > 0) {
        if (any) menu.addSeparator();
        for (const s of freeSystem) {
          any = true;
          menu.addItem(item => item.setTitle(`⚙ ${s.label}`).onClick(() => {
            operatorFormFields.push({ attribute_id: s.id, required: false });
            redrawOperatorForm();
          }));
        }
      }
      if (!any) { new Notice('Все доступные поля уже добавлены в форму испытателя'); return; }
      menu.showAtMouseEvent(ev);
    });

    // Таймер (2026-08-28, WP3c ч.2; переработано 2026-08-29 по живой жалобе —
    // единственная фиксированная кнопка "Зафиксировать событие" не подходила:
    // лаборатории называют разные события по-разному, у каждого свой результат
    // исполнения). Список именованных кнопок — каждая либо "capture" (пишет в
    // 2 существующих атрибута метода, останавливает таймер, напр. "Зафиксировано
    // воспламенение"), либо "log" (добавляет запись в один event_log-атрибут,
    // НЕ останавливает таймер, напр. "зафиксирована вспышка до 5 с"). Ссылается
    // на атрибуты ПО ID — сами атрибуты заводятся как обычно (renderAttributeRows).
    const timerBody = operatorFormBody.createDiv({ cls: 'tn-lims-mt8' });
    const redrawTimerConfig = (): void => {
      timerBody.empty();
      const enabledLabel = timerBody.createEl('label', { cls: 'tn-lims-flex' });
      const enabledCb = enabledLabel.createEl('input', { attr: { type: 'checkbox' } });
      enabledCb.checked = !!timerConfig;
      enabledLabel.createSpan({ text: 'Включить таймер (секундомер + кнопки событий)' });
      enabledCb.addEventListener('change', () => {
        timerConfig = enabledCb.checked ? { buttons: [] } : undefined;
        redrawTimerConfig();
      });
      if (!timerConfig) return;

      const boolAttrs = attrs.filter(a => a.id && a.data_type === 'boolean');
      const numAttrs = attrs.filter(a => a.id && (a.data_type === 'int' || a.data_type === 'float'));
      const logAttrs = attrs.filter(a => a.id && a.data_type === 'event_log');

      timerBody.createDiv({ cls: 'tn-lims-meta tn-lims-mt8' }).setText('Кнопки события:');
      const buttonsListEl = timerBody.createDiv();
      const redrawButtons = (): void => {
        buttonsListEl.empty();
        timerConfig!.buttons.forEach((btn, i) => {
          const btnRow = buttonsListEl.createDiv({ cls: 'tn-lims-flex tn-lims-mt8' });
          const labelInput = btnRow.createEl('input', {
            attr: { type: 'text', placeholder: 'название кнопки, напр. Зафиксировано воспламенение' },
            cls: 'tn-lims-input',
          });
          labelInput.value = btn.label;
          labelInput.addEventListener('change', () => { btn.label = labelInput.value.trim(); });

          const kindSelect = btnRow.createEl('select', { cls: 'tn-lims-select' });
          kindSelect.createEl('option', { attr: { value: 'capture' }, text: 'Захват события (2 поля, стоп)' });
          kindSelect.createEl('option', { attr: { value: 'log' }, text: 'Лог наблюдений (не стоп)' });
          kindSelect.value = btn.action.kind;
          kindSelect.addEventListener('change', () => {
            btn.action = kindSelect.value === 'capture'
              ? { kind: 'capture', booleanFieldId: boolAttrs[0]?.id || '', secondsFieldId: numAttrs[0]?.id || '' }
              : { kind: 'log', attributeId: logAttrs[0]?.id || '' };
            redrawButtons();
          });

          if (btn.action.kind === 'capture') {
            const action = btn.action;
            if (boolAttrs.length === 0 || numAttrs.length === 0) {
              btnRow.createSpan({ cls: 'tn-lims-meta', text: 'нужен атрибут "Да/Нет" и числовой — заведите выше' });
            } else {
              const boolSelect = btnRow.createEl('select', { cls: 'tn-lims-select' });
              for (const a of boolAttrs) boolSelect.createEl('option', { attr: { value: a.id }, text: a.name || a.id });
              boolSelect.value = action.booleanFieldId;
              boolSelect.addEventListener('change', () => { action.booleanFieldId = boolSelect.value; });
              const numSelect = btnRow.createEl('select', { cls: 'tn-lims-select' });
              for (const a of numAttrs) numSelect.createEl('option', { attr: { value: a.id }, text: a.name || a.id });
              numSelect.value = action.secondsFieldId;
              numSelect.addEventListener('change', () => { action.secondsFieldId = numSelect.value; });
            }
          } else {
            const action = btn.action;
            if (logAttrs.length === 0) {
              btnRow.createSpan({ cls: 'tn-lims-meta', text: 'нужен атрибут типа "Лог наблюдений" — заведите выше' });
            } else {
              const logSelect = btnRow.createEl('select', { cls: 'tn-lims-select' });
              for (const a of logAttrs) logSelect.createEl('option', { attr: { value: a.id }, text: a.name || a.id });
              logSelect.value = action.attributeId;
              logSelect.addEventListener('change', () => { action.attributeId = logSelect.value; });
            }
          }

          const rmBtn = btnRow.createEl('button', { text: '✖', cls: 'tn-btn tn-btn-ghost' });
          rmBtn.addEventListener('click', () => { timerConfig!.buttons.splice(i, 1); redrawButtons(); });
        });
      };
      redrawButtons();
      const addBtnRow = timerBody.createDiv({ cls: 'tn-lims-flex tn-lims-mt8' });
      const addBtn = addBtnRow.createEl('button', { text: '➕ Кнопка', cls: 'tn-btn tn-btn-ghost' });
      addBtn.addEventListener('click', () => {
        timerConfig!.buttons.push({
          label: '',
          action: { kind: 'capture', booleanFieldId: boolAttrs[0]?.id || '', secondsFieldId: numAttrs[0]?.id || '' },
        });
        redrawButtons();
      });
    };
    redrawTimerConfig();

    // ---- Блок 4: параметры калибровки (2026-08-26) — атрибуты, которые
    // испытатель заполняет ПРИ калибровке оборудования (см. equipment_ext.go,
    // handleCreateEquipmentCalibration) + форма для испытателя (та же схема, что
    // у обычных результатов, но свой список атрибутов и свои системные поля:
    // Дата калибровки/Температура воздуха в лаборатории/Атмосферное давление/
    // Влажность воздуха — универсальны для ЛЮБОГО метода, не заводятся здесь).
    // calibrationAttrs объявлен выше — его же читает редактор блоков. ----
    const calibrationBody = this.renderCollapsibleSection(form, 'Параметры калибровки');
    calibrationBody.createDiv({ cls: 'tn-lims-meta' }).setText(
      'Атрибуты и форма для испытателя, применяемые при калибровке оборудования, для которого этот метод — «Основной» (см. вкладку «Оборудование»).',
    );
    calibrationBody.createEl('h4', { text: 'Атрибуты калибровки' });
    const calibrationAttrsListEl = calibrationBody.createDiv();
    let redrawCalibrationAttrs: () => void = () => {};
    const onCalibrationAttrsChanged = (): void => { redrawCalibrationAttrs(); redrawCalibrationOperatorForm(); };
    redrawCalibrationAttrs = () => {
      calibrationAttrsListEl.empty();
      this.renderCalibrationAttributeRows(calibrationAttrsListEl, calibrationAttrs, methodId, onCalibrationAttrsChanged);
    };
    redrawCalibrationAttrs();
    const addCalibrationAttrBtn = calibrationBody.createEl('button', { text: '➕ Добавить атрибут', cls: 'tn-btn tn-btn-ghost' });
    addCalibrationAttrBtn.addEventListener('click', () => {
      calibrationAttrs.push({ id: '', name: '', data_type: 'text' });
      onCalibrationAttrsChanged();
    });

    const calibrationOperatorFormFields: OperatorFormField[] = cfg.calibration_operator_form.fields
      .filter(f => calibrationAttrs.some(a => a.id === f.attribute_id))
      .map(f => ({ ...f }));
    calibrationBody.createEl('h4', { text: 'Форма для испытателя' });
    const calibrationOperatorFormListEl = calibrationBody.createDiv();
    const calibrationOperatorFormPreviewEl = calibrationBody.createDiv();
    let redrawCalibrationOperatorForm: () => void = () => {};
    redrawCalibrationOperatorForm = () => {
      calibrationOperatorFormListEl.empty();
      this.renderCalibrationOperatorFormRows(calibrationOperatorFormListEl, calibrationOperatorFormFields, calibrationAttrs, () => redrawCalibrationOperatorForm());
      this.renderCalibrationOperatorFormPreview(calibrationOperatorFormPreviewEl, calibrationOperatorFormFields, calibrationAttrs);
    };
    redrawCalibrationOperatorForm();
    const addCalibrationFieldBtn = calibrationBody.createEl('button', { text: '➕ Поле формы', cls: 'tn-btn tn-btn-ghost' });
    addCalibrationFieldBtn.addEventListener('click', () => {
      const free = calibrationAttrs.find(a => a.id && !calibrationOperatorFormFields.some(f => f.attribute_id === a.id));
      if (!free) { new Notice('Все атрибуты калибровки уже добавлены в форму испытателя'); return; }
      calibrationOperatorFormFields.push({ attribute_id: free.id, required: false });
      redrawCalibrationOperatorForm();
    });

    // buildPatch/performSave вынесены в переиспользуемые замыкания — их же
    // использует проверка несохранённых изменений при закрытии окна
    // (MethodConfigModal.close, 2026-08-23 — прямой запрос пользователя: не
    // было защиты от потери правок при случайном закрытии конфигуратора).
    const buildPatch = (): Partial<MethodConfig> & { lab_ids?: number[]; description?: string; determinable_indicators?: string[] } => {
      const attrIds = new Set(attrs.map(a => a.id));
      // Баг 2026-08-28 (живая жалоба пользователя — добавил системные поля
      // (report_date/exp_date/amb_*) в форму испытателя, при сохранении они
      // пропадали): этот фильтр разрешал только id реальных атрибутов метода,
      // хотя UI (см. добавление через OPERATOR_FORM_SYSTEM_FIELDS выше) явно
      // позволяет добавлять и системные поля — они молча вырезались при save.
      const allowedFieldIds = new Set([...attrIds, ...OPERATOR_FORM_SYSTEM_FIELDS.map(s => s.id)]);
      // Группы (2026-09-11): в схему уходят только названные — безымянная
      // группа не на что не ссылается и мешает выбору в списке. У поля,
      // ссылающегося на отсутствующую группу, ссылка снимается: иначе оно
      // пропало бы из формы испытателя (рендерилось бы в блок, которого нет).
      const keptGroups = operatorFormGroups.filter(g => g.id && g.title);
      const keptGroupIds = new Set(keptGroups.map(g => g.id));
      const keptFields = operatorFormFields
        .filter(f => allowedFieldIds.has(f.attribute_id))
        .map(f => (f.group_id && !keptGroupIds.has(f.group_id) ? { ...f, group_id: undefined } : f));
      return {
        lab_ids: getLabIDs(),
        description: description.value.trim(),
        input_parameters: attrs,
        classification: rules,
        chart_configs: charts,
        presentation: { blocks },
        operator_form: { fields: keptFields, groups: keptGroups, timer: timerConfig },
        calibration_attributes: calibrationAttrs,
        calibration_operator_form: {
          fields: calibrationOperatorFormFields.filter(f => calibrationAttrs.some(a => a.id === f.attribute_id)),
        },
        report_instruction: reportInstruction.value.trim(),
        determinable_indicators: determinableIndicators.filter(Boolean),
      };
    };
    // Снимок "как сохранено" — сравнение с текущим buildPatch() определяет
    // isDirty(); обновляется на текущее состояние после каждого удачного
    // сохранения (иначе сразу после «Сохранить» окно продолжило бы считаться
    // "с несохранёнными изменениями" и спрашивало бы повторно при закрытии).
    let savedSnapshot = JSON.stringify(buildPatch());
    const performSave = async (): Promise<boolean> => {
      const labIDs = getLabIDs();
      if (labIDs.length === 0) { new Notice('Укажите хотя бы одну лабораторию'); return false; }
      const validationError = this.validateAttributesAndRules(attrs, rules) || this.validateCharts(charts);
      if (validationError) { new Notice(validationError); return false; }
      try {
        await this.plugin.syncService.updateMethodConfig(methodId, buildPatch());
        await this.plugin.refreshMethods();
        new Notice('Конфиг метода обновлён');
        await this.renderMethods();
        savedSnapshot = JSON.stringify(buildPatch());
        return true;
      } catch (e: unknown) {
        new Notice(`Ошибка: ${errorMessage(e)}`);
        return false;
      }
    };

    const saveBtn = form.createEl('button', { text: '💾 Сохранить', cls: 'tn-btn tn-btn-primary' });
    saveBtn.addEventListener('click', () => { void performSave(); });

    return {
      isDirty: () => JSON.stringify(buildPatch()) !== savedSnapshot,
      save: performSave,
    };
  }

  /** Список блоков документа (2026-08-23) — каждый блок своя карточка:
   * заголовок (для списка, не печатается), три галочки видимости, редактор
   * содержимого (block-editor.ts — визуальный, с чипами-плейсхолдерами),
   * привязанный график. Перетаскивание — порядок блоков в документе. */
  private renderBlocksList(container: HTMLElement, blocks: DocumentBlock[], attrs: MethodAttribute[], charts: ChartConfig[], calibrationAttrs: CalibrationAttribute[]): void {
    let dragFromIdx: number | null = null;
    const redraw = (): void => {
      container.empty();
      this.renderBlocksList(container, blocks, attrs, charts, calibrationAttrs);
    };
    blocks.forEach((block, idx) => {
      const card = container.createDiv({ cls: 'tn-lims-method', attr: { draggable: 'true' } });
      card.style.cursor = 'grab';
      card.addEventListener('dragstart', (ev) => { dragFromIdx = idx; ev.stopPropagation(); });
      card.addEventListener('dragover', (ev) => ev.preventDefault());
      card.addEventListener('drop', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (dragFromIdx === null || dragFromIdx === idx) return;
        const [moved] = blocks.splice(dragFromIdx, 1);
        blocks.splice(idx, 0, moved);
        dragFromIdx = null;
        redraw();
      });

      const head = card.createDiv({ cls: 'tn-lims-flex' });
      head.createSpan({ text: '⠿', cls: 'tn-lims-meta' });
      const titleInput = head.createEl('input', {
        attr: { type: 'text', placeholder: 'Название блока (напр. «Общая информация»)' },
        cls: 'tn-lims-input',
      });
      titleInput.value = block.title;
      titleInput.addEventListener('change', () => { block.title = titleInput.value.trim() || 'Без названия'; });

      const uiLabel = head.createEl('label', { cls: 'tn-lims-flex' });
      const uiCb = uiLabel.createEl('input', { attr: { type: 'checkbox' } });
      uiCb.checked = block.show_in_ui;
      uiLabel.createSpan({ text: 'Кратко' });
      uiCb.addEventListener('change', () => { block.show_in_ui = uiCb.checked; });

      const excerptLabel = head.createEl('label', { cls: 'tn-lims-flex' });
      const excerptCb = excerptLabel.createEl('input', { attr: { type: 'checkbox' } });
      excerptCb.checked = block.show_in_excerpt;
      excerptLabel.createSpan({ text: 'Выписка' });
      excerptCb.addEventListener('change', () => { block.show_in_excerpt = excerptCb.checked; });

      const protoLabel = head.createEl('label', { cls: 'tn-lims-flex' });
      const protoCb = protoLabel.createEl('input', { attr: { type: 'checkbox' } });
      protoCb.checked = block.show_in_protocol;
      protoLabel.createSpan({ text: 'Протокол' });
      protoCb.addEventListener('change', () => { block.show_in_protocol = protoCb.checked; });

      // Справка (2026-09-04) — содержимое всплывающей подсказки над "Не
      // соответствует" в веб-портале; свой независимый флаг, отдельный от
      // "Выписка" (раньше подсказка ошибочно переиспользовала show_in_excerpt).
      const helpLabel = head.createEl('label', { cls: 'tn-lims-flex' });
      const helpCb = helpLabel.createEl('input', { attr: { type: 'checkbox' } });
      helpCb.checked = block.show_in_help;
      helpLabel.createSpan({ text: 'Справка' });
      helpCb.addEventListener('change', () => { block.show_in_help = helpCb.checked; });

      const delBtn = head.createEl('button', { text: '✖ Удалить блок', cls: 'tn-btn tn-btn-ghost' });
      delBtn.addEventListener('click', () => {
        if (block.content.length > 0 && !window.confirm(`Удалить блок «${block.title}»?`)) return;
        blocks.splice(idx, 1);
        redraw();
      });

      const bodyEl = card.createDiv();
      renderBlockEditor(bodyEl, block, { app: this.app, attrs, charts, calibrationAttrs }, redraw);
    });
  }

  /** Строки формы для испытателя (блок 3в) — тот же паттерн drag-and-drop, что
   * представление: выбор атрибута, подпись, «обязательное», подсказка. */
  /** Редактор групп полей формы испытателя (2026-09-11, по итогам боевого
   * применения ЛИМС Мобайл на заявке 451/2026 — часть полей общая на все серии
   * эксперимента, и переписывать их в каждой серии заново незачем). Дизайн:
   * docs/superpowers/specs/2026-09-11-sbe-lims-operator-form-groups-design.md.
   * Состав группы задаётся не здесь, а выбором группы в строке самого поля
   * (см. renderOperatorFormRows) — один источник правды о принадлежности,
   * иначе список полей и список групп разъезжались бы. */
  private renderOperatorFormGroups(
    container: HTMLElement, groups: OperatorFormGroup[], fields: OperatorFormField[], onChange: () => void,
  ): void {
    container.createDiv({ cls: 'tn-lims-meta' }).setText(
      'Группы полей — блок с общим заголовком. Группу можно пометить обязательной и настроить, ' +
      'чтобы во 2-й и последующих сериях она была свёрнута, а значения подставлялись из предыдущей серии:',
    );
    groups.forEach((g, idx) => {
      const row = container.createDiv({ cls: 'tn-lims-method' });
      const rowFlex = row.createDiv({ cls: 'tn-lims-flex' });
      const titleInput = rowFlex.createEl('input', {
        attr: { type: 'text', placeholder: 'название группы, напр. Условия монтажа' },
        cls: 'tn-lims-input',
      });
      titleInput.value = g.title;
      titleInput.addEventListener('change', () => { g.title = titleInput.value.trim(); onChange(); });

      const reqLabel = rowFlex.createEl('label', { cls: 'tn-lims-flex' });
      const reqCb = reqLabel.createEl('input', { attr: { type: 'checkbox' } });
      reqCb.checked = g.required === true;
      reqLabel.createSpan({ text: 'обязательная' });
      reqCb.addEventListener('change', () => { g.required = reqCb.checked ? true : undefined; onChange(); });

      const nextSelect = rowFlex.createEl('select', { cls: 'tn-lims-select' });
      nextSelect.createEl('option', { attr: { value: 'expanded' }, text: 'во 2-й и далее: показывать как обычно' });
      nextSelect.createEl('option', {
        attr: { value: 'collapsed_inherit' }, text: 'во 2-й и далее: свернуть, значения из предыдущей серии',
      });
      nextSelect.value = g.next_series || 'expanded';
      nextSelect.addEventListener('change', () => {
        g.next_series = nextSelect.value === 'collapsed_inherit' ? 'collapsed_inherit' : undefined;
        onChange();
      });

      const delBtn = rowFlex.createEl('button', { text: '✖', cls: 'tn-btn tn-btn-ghost' });
      delBtn.setAttribute('title', 'Удалить группу — поля останутся в форме, просто без группы');
      delBtn.addEventListener('click', () => {
        for (const f of fields) {
          if (f.group_id === g.id) f.group_id = undefined;
        }
        groups.splice(idx, 1);
        onChange();
      });

      // Условие показа группы — та же панель, что у поля; в условии доступны
      // поля ВНЕ этой группы: условие по собственному полю зацикливало бы показ
      // (поле видно, только если группа видна).
      const visBtn = row.createEl('button', {
        text: g.visibility ? '👁 условие показа ✓' : '👁 условие показа',
        cls: 'tn-btn tn-btn-ghost',
      });
      visBtn.addEventListener('click', () => this.toggleVisibilityPanel(
        row, g, fields.filter(f => f.group_id !== g.id), onChange,
      ));

      const members = fields.filter(f => f.group_id === g.id).length;
      row.createDiv({ cls: 'tn-lims-meta' }).setText(
        members > 0
          ? `Полей в группе: ${members}`
          : 'Полей в группе нет — выберите эту группу в строке нужного поля ниже',
      );
    });
    const addBtn = container.createEl('button', { text: '➕ Группа', cls: 'tn-btn tn-btn-ghost' });
    addBtn.addEventListener('click', () => {
      let id = `g${Date.now().toString(36)}`;
      let suffix = 1;
      while (groups.some(g => g.id === id)) {
        id = `g${Date.now().toString(36)}_${suffix}`;
        suffix += 1;
      }
      groups.push({ id, title: '' });
      onChange();
    });
  }

  private renderOperatorFormRows(
    container: HTMLElement,
    fields: OperatorFormField[],
    attrs: MethodAttribute[],
    groups: OperatorFormGroup[],
    onChange: () => void,
  ): void {
    let dragFromIdx: number | null = null;
    fields.forEach((f, idx) => {
      const row = container.createDiv({ cls: 'tn-lims-method', attr: { draggable: 'true' } });
      row.style.cursor = 'grab';
      row.addEventListener('dragstart', () => { dragFromIdx = idx; });
      row.addEventListener('dragover', (ev) => { ev.preventDefault(); });
      row.addEventListener('drop', (ev) => {
        ev.preventDefault();
        if (dragFromIdx === null || dragFromIdx === idx) return;
        const [moved] = fields.splice(dragFromIdx, 1);
        fields.splice(idx, 0, moved);
        dragFromIdx = null;
        onChange();
      });

      const rowFlex = row.createDiv({ cls: 'tn-lims-flex' });
      rowFlex.createSpan({ text: '⠿', cls: 'tn-lims-meta' });
      const attrSelect = rowFlex.createEl('select', { cls: 'tn-lims-select' });
      const attrGroup = attrSelect.createEl('optgroup', { attr: { label: 'Атрибуты метода' } });
      for (const a of attrs) {
        if (!a.id) continue;
        // Типы, не предназначенные для ручного ввода (см. isNonFormAttributeType),
        // в списке не предлагаются — кроме случая, когда именно этот атрибут уже
        // стоит в поле у существующего метода: иначе список показал бы чужое
        // значение и подменил бы его при первой же правке строки.
        if (isNonFormAttributeType(a.data_type) && a.id !== f.attribute_id) continue;
        attrGroup.createEl('option', { attr: { value: a.id }, text: a.name || a.id });
      }
      const systemGroup = attrSelect.createEl('optgroup', { attr: { label: 'Системные' } });
      for (const s of OPERATOR_FORM_SYSTEM_FIELDS) {
        systemGroup.createEl('option', { attr: { value: s.id }, text: s.label });
      }
      attrSelect.value = f.attribute_id;
      attrSelect.addEventListener('change', () => { f.attribute_id = attrSelect.value; onChange(); });

      const labelInput = rowFlex.createEl('input', {
        attr: { type: 'text', placeholder: 'подпись для испытателя (по умолчанию — название атрибута)' },
        cls: 'tn-lims-input',
      });
      labelInput.value = f.label || '';
      labelInput.addEventListener('change', () => { f.label = labelInput.value.trim() || undefined; onChange(); });

      const reqLabel = rowFlex.createEl('label', { cls: 'tn-lims-flex' });
      const reqCb = reqLabel.createEl('input', { attr: { type: 'checkbox' } });
      reqCb.checked = f.required;
      reqLabel.createSpan({ text: 'обязательное' });
      reqCb.addEventListener('change', () => { f.required = reqCb.checked; onChange(); });

      // Группа поля (2026-09-11) — выбор переставляет поле к остальным полям
      // своей группы: порядок списка и есть порядок рендера, а группа рисуется
      // на месте своего первого поля, поэтому «разорванная» группа выглядела бы
      // двумя блоками с одним заголовком.
      if (groups.length > 0) {
        const groupSelect = rowFlex.createEl('select', { cls: 'tn-lims-select' });
        groupSelect.createEl('option', { attr: { value: '' }, text: '— без группы —' });
        for (const g of groups) groupSelect.createEl('option', { attr: { value: g.id }, text: g.title || g.id });
        groupSelect.value = f.group_id || '';
        groupSelect.addEventListener('change', () => {
          f.group_id = groupSelect.value || undefined;
          moveFieldToItsGroup(fields, idx);
          onChange();
        });
      }

      const delBtn = rowFlex.createEl('button', { text: '✖', cls: 'tn-btn tn-btn-ghost' });
      delBtn.addEventListener('click', () => { fields.splice(idx, 1); onChange(); });

      const helpInput = row.createEl('input', {
        attr: { type: 'text', placeholder: 'подсказка испытателю (опц.)' },
        cls: 'tn-lims-input',
      });
      helpInput.value = f.help_text || '';
      helpInput.addEventListener('change', () => { f.help_text = helpInput.value.trim() || undefined; onChange(); });

      // Дефолт + условная видимость (2026-08-28, WP3c) — резолвим тип поля
      // (атрибут метода или системное) один раз, обе секции от него зависят.
      const resolvedAttr = attrs.find(a => a.id === f.attribute_id);
      const resolvedSys = OPERATOR_FORM_SYSTEM_FIELDS.find(s => s.id === f.attribute_id);
      const resolvedType = resolvedAttr?.data_type || resolvedSys?.data_type;

      const defaultRow = row.createDiv({ cls: 'tn-lims-flex' });
      if (resolvedType === 'select' || resolvedType === 'boolean') {
        defaultRow.createSpan({ cls: 'tn-lims-meta', text: 'Дефолт:' });
        const defSelect = defaultRow.createEl('select', { cls: 'tn-lims-select' });
        defSelect.createEl('option', { attr: { value: '' }, text: '— нет —' });
        const opts = resolvedType === 'boolean' ? ['Да', 'Нет'] : (resolvedAttr?.options || []);
        for (const o of opts) defSelect.createEl('option', { attr: { value: o }, text: o });
        defSelect.value = f.default?.kind === 'literal' ? f.default.value : '';
        defSelect.addEventListener('change', () => {
          f.default = defSelect.value ? { kind: 'literal', value: defSelect.value } : undefined;
          onChange();
        });
      } else if (resolvedType === 'date') {
        const defLabel = defaultRow.createEl('label', { cls: 'tn-lims-flex' });
        const defCb = defLabel.createEl('input', { attr: { type: 'checkbox' } });
        defCb.checked = f.default?.kind === 'today';
        defLabel.createSpan({ text: 'по умолчанию — сегодня' });
        defCb.addEventListener('change', () => {
          f.default = defCb.checked ? { kind: 'today' } : undefined;
          onChange();
        });
      }
      // Другие типы (int/float/photo/curve) — без UI дефолта, не запрошено.

      // Условная видимость — тот же toggle-панель паттерн, что у синонимов
      // атрибута (toggleSynonymsPanel): кнопка добавляет/убирает панель.
      const visBtn = row.createEl('button', {
        text: f.visibility ? '👁 условие показа ✓' : '👁 условие показа',
        cls: 'tn-btn tn-btn-ghost',
      });
      visBtn.addEventListener('click', () => this.toggleVisibilityPanel(
        row, f, fields.filter(other => other !== f), onChange,
      ));

      // Рекомендуемые значения (2026-08-29, живая жалоба) — только для обычного
      // текстового поля: у select/boolean уже есть жёсткий список вариантов,
      // остальные типы (число/дата/время) не запрошены пользователем.
      if (resolvedType === 'text') {
        const sugBtn = row.createEl('button', {
          text: f.suggestions && f.suggestions.length > 0 ? '💡 рекомендуемые значения ✓' : '💡 рекомендуемые значения',
          cls: 'tn-btn tn-btn-ghost',
        });
        sugBtn.addEventListener('click', () => this.toggleSuggestionsPanel(row, f, onChange));
      }
    });
  }

  /** Рекомендуемые значения поля формы (2026-08-29, живая жалоба — испытатель
   * должен был набирать стандартные формулировки типа "Асбоцементный лист,
   * толщиной 10 мм" вручную и мог ошибиться в букве). Тот же
   * toggle-по-кнопке паттерн, что toggleVisibilityPanel/toggleSynonymsPanel;
   * тот же flat-список-с-добавлением, что renderSelectOptionsEditor, но над
   * OperatorFormField.suggestions, а не MethodAttribute.options — НЕ
   * ограничивает ввод (в отличие от select): кнопки только подставляют текст. */
  private toggleSuggestionsPanel(row: HTMLElement, f: OperatorFormField, onChange: () => void): void {
    const existing = row.querySelector('.tn-lims-suggestions');
    if (existing) { existing.remove(); return; }
    const panel = row.createDiv({ cls: 'tn-lims-suggestions tn-lims-series-form' });
    panel.createDiv({ cls: 'tn-lims-meta' }).setText(
      'Кнопки-подсказки под полем — клик подставляет точный текст, поле остаётся свободным вводом:',
    );
    const listEl = panel.createDiv();
    const redraw = (): void => {
      listEl.empty();
      (f.suggestions || []).forEach((s, i) => {
        const sRow = listEl.createDiv({ cls: 'tn-lims-flex' });
        const sInput = sRow.createEl('input', { attr: { type: 'text' }, cls: 'tn-lims-input' });
        sInput.value = s;
        sInput.addEventListener('change', () => { f.suggestions![i] = sInput.value.trim(); });
        const rmBtn = sRow.createEl('button', { text: '✖', cls: 'tn-btn tn-btn-ghost' });
        rmBtn.addEventListener('click', () => {
          f.suggestions!.splice(i, 1);
          if (f.suggestions!.length === 0) f.suggestions = undefined;
          redraw();
        });
      });
    };
    redraw();
    const addRow = panel.createDiv({ cls: 'tn-lims-flex' });
    const newInput = addRow.createEl('input', {
      attr: { type: 'text', placeholder: 'напр. Асбоцементный лист, толщиной 10 мм' },
      cls: 'tn-lims-input',
    });
    const addBtn = addRow.createEl('button', { text: '➕ Значение', cls: 'tn-btn tn-btn-ghost' });
    addBtn.addEventListener('click', () => {
      const v = newInput.value.trim();
      if (!v) return;
      if (!f.suggestions) f.suggestions = [];
      f.suggestions.push(v);
      newInput.value = '';
      redraw();
    });
    const doneBtn = panel.createEl('button', { text: 'Готово', cls: 'tn-btn tn-btn-primary' });
    doneBtn.addEventListener('click', () => { panel.remove(); onChange(); });
  }

  /** Панель условной видимости (2026-08-28, WP3c; с 2026-09-11 обслуживает и
   * поле, и ГРУППУ полей — носитель передаётся как объект с полем visibility)
   * — тот же toggle-по-кнопке паттерн, что toggleSynonymsPanel.
   * `conditionFields` — поля, по которым можно строить условие: для поля это
   * все остальные поля формы, для группы — поля вне неё (условие по
   * собственному полю группы зацикливало бы показ). Условие всегда ссылается
   * на то, что испытатель уже мог заполнить в этой же форме, не на
   * произвольный атрибут метода. */
  private toggleVisibilityPanel(
    row: HTMLElement, target: { visibility?: OperatorFormVisibility }, conditionFields: OperatorFormField[],
    onChange: () => void,
  ): void {
    const existing = row.querySelector('.tn-lims-visibility');
    if (existing) { existing.remove(); return; }
    const panel = row.createDiv({ cls: 'tn-lims-visibility tn-lims-series-form' });
    panel.createDiv({ cls: 'tn-lims-meta' }).setText('Показывать только если (условия ниже):');

    const logicSelect = panel.createEl('select', { cls: 'tn-lims-select' });
    logicSelect.createEl('option', { attr: { value: 'and' }, text: 'выполняются ВСЕ условия (И)' });
    logicSelect.createEl('option', { attr: { value: 'or' }, text: 'выполняется ХОТЯ БЫ ОДНО (ИЛИ)' });
    logicSelect.value = target.visibility?.logic || 'and';
    logicSelect.addEventListener('change', () => {
      if (!target.visibility) target.visibility = { logic: 'and', conditions: [] };
      target.visibility.logic = logicSelect.value as 'and' | 'or';
    });

    const condListEl = panel.createDiv();
    const redrawConditions = (): void => {
      condListEl.empty();
      const conditions = target.visibility?.conditions || [];
      conditions.forEach((cond, i) => {
        const condRow = condListEl.createDiv({ cls: 'tn-lims-flex' });
        const fieldSelect = condRow.createEl('select', { cls: 'tn-lims-select' });
        for (const other of conditionFields) {
          fieldSelect.createEl('option', { attr: { value: other.attribute_id }, text: other.label || other.attribute_id });
        }
        fieldSelect.value = cond.field;
        fieldSelect.addEventListener('change', () => { cond.field = fieldSelect.value; });
        const opSelect = condRow.createEl('select', { cls: 'tn-lims-select' });
        for (const [val, label] of COMPARISON_OPERATOR_OPTIONS) opSelect.createEl('option', { attr: { value: val }, text: label });
        opSelect.value = cond.operator;
        opSelect.addEventListener('change', () => { cond.operator = opSelect.value as ComparisonOperator; });
        const valInput = condRow.createEl('input', { attr: { type: 'text', placeholder: 'значение' }, cls: 'tn-lims-input' });
        valInput.value = cond.value;
        valInput.addEventListener('change', () => { cond.value = valInput.value; });
        const rmBtn = condRow.createEl('button', { text: '✖', cls: 'tn-btn tn-btn-ghost' });
        rmBtn.addEventListener('click', () => {
          const vis = target.visibility;
          if (!vis) return;
          vis.conditions.splice(i, 1);
          if (vis.conditions.length === 0) target.visibility = undefined;
          redrawConditions();
        });
      });
    };
    redrawConditions();
    const addCondBtn = panel.createEl('button', { text: '➕ Условие', cls: 'tn-btn tn-btn-ghost' });
    addCondBtn.addEventListener('click', () => {
      if (conditionFields.length === 0) return;
      if (!target.visibility) target.visibility = { logic: logicSelect.value as 'and' | 'or', conditions: [] };
      target.visibility.conditions.push({ field: conditionFields[0].attribute_id, operator: '==', value: '' });
      redrawConditions();
    });
    const doneBtn = panel.createEl('button', { text: 'Готово', cls: 'tn-btn tn-btn-primary' });
    doneBtn.addEventListener('click', () => { panel.remove(); onChange(); });
  }

  /** Read-only предпросмотр «как увидит испытатель» — поля формы отрисованы
   * disabled, только layout. Реквизиты заявки/объекта (2026-08-23, без
   * data_type в SYSTEM_PLACEHOLDERS — см. block-editor.ts) сюда добавить
   * нельзя, испытатель их не вводит, они уже известны из самой заявки;
   * показаны отдельной справочной строкой. Остальные системные (даты/условия
   * среды) — обычные добавляемые поля формы наравне с атрибутами метода
   * (2026-08-27, раньше считались "подставляются сами" без права выбора). */
  private renderOperatorFormPreview(
    container: HTMLElement, fields: OperatorFormField[], attrs: MethodAttribute[], groups: OperatorFormGroup[],
  ): void {
    container.empty();
    const referenceOnly = SYSTEM_PLACEHOLDERS.filter(s => !s.data_type);
    container.createDiv({ cls: 'tn-lims-meta' }).setText(
      'Справочно (уже известно из заявки, испытатель не вводит — доступно только как плейсхолдер в блоках представления):',
    );
    const sysRow = container.createDiv({ cls: 'tn-lims-flex tn-lims-mb8' });
    sysRow.createSpan({ text: referenceOnly.map(s => s.label).join(', ') + '.' });
    if (fields.length === 0) return;
    container.createDiv({ cls: 'tn-lims-meta' }).setText('Предпросмотр — как увидит испытатель:');
    // Блок группы (2026-09-11) создаётся на ПЕРВОМ её поле и переиспользуется
    // дальше — ровно так же, как это делает мобильная форма, поэтому
    // предпросмотр показывает тот же порядок, что увидит испытатель.
    const groupById = new Map(groups.map(g => [g.id, g] as const));
    const groupHosts = new Map<string, HTMLElement>();
    const hostFor = (field: OperatorFormField): HTMLElement => {
      const group = field.group_id ? groupById.get(field.group_id) : undefined;
      if (!group) return container;
      const already = groupHosts.get(group.id);
      if (already) return already;
      const box = container.createDiv({ cls: 'tn-lims-form-group' });
      box.createDiv({ cls: 'tn-lims-form-group-title' })
        .setText(group.title + (group.required ? ' *' : ''));
      if (group.next_series === 'collapsed_inherit') {
        box.createDiv({ cls: 'tn-lims-meta' }).setText(
          `Во 2-й и последующих сериях свёрнута за кнопкой «Показать ${group.title}», ` +
          'значения подставляются из предыдущей серии.',
        );
      }
      if (group.visibility) {
        box.createDiv({ cls: 'tn-lims-meta' }).setText('Показывается только при выполнении условия.');
      }
      groupHosts.set(group.id, box);
      return box;
    };
    for (const f of fields) {
      const attr = attrs.find(a => a.id === f.attribute_id);
      const sys = OPERATOR_FORM_SYSTEM_FIELDS.find(s => s.id === f.attribute_id);
      const row = hostFor(f).createDiv({ cls: 'tn-lims-flex' });
      row.createSpan({ text: (f.label || attr?.name || sys?.label || f.attribute_id) + (f.required ? ' *' : '') });
      const input = row.createEl('input', { attr: { type: 'text', disabled: true }, cls: 'tn-lims-input' });
      const dataType = attr?.data_type || sys?.data_type;
      input.placeholder = dataType === 'photo' ? '[фото]' : dataType || '';
      if (f.help_text) row.createSpan({ text: f.help_text, cls: 'tn-lims-meta' });
    }
  }

  /** Универсальные системные поля калибровки (2026-08-26) — одни и те же для
   * ЛЮБОГО метода, тот же принцип, что SYSTEM_PLACEHOLDERS у обычных результатов
   * (см. AGENTS.md, «Правило: системные атрибуты»): не заводятся как
   * CalibrationAttribute метода, заполняются испытателем всегда, автоматически
   * показываются в форме. Дата калибровки — отдельное обязательное поле формы
   * (не входит в этот список — оно не «системное дополнение», а сама суть записи). */
  private static readonly CALIBRATION_SYSTEM_FIELDS = [
    'Температура воздуха в лаборатории', 'Атмосферное давление', 'Влажность воздуха',
  ];

  /** Построчный редактор «Атрибуты калибровки» — проще renderAttributeRows: без
   * fill_method/level/formula/aggregation/synonyms — значение калибровки всегда
   * вводится вручную испытателем ровно один раз за запись журнала, ни расчётов,
   * ни агрегации по сериям здесь нет. */
  private renderCalibrationAttributeRows(
    container: HTMLElement, attrs: CalibrationAttribute[], methodId: number, onChange: () => void,
  ): void {
    attrs.forEach((attr, idx) => {
      const row = container.createDiv({ cls: 'tn-lims-method tn-lims-flex' });
      const idInput = row.createEl('input', { attr: { type: 'text', placeholder: 'id (напр. deviation)' }, cls: 'tn-lims-input' });
      idInput.value = attr.id;
      idInput.addEventListener('change', () => { attr.id = idInput.value.trim(); onChange(); });
      const nameInput = row.createEl('input', { attr: { type: 'text', placeholder: 'Название' }, cls: 'tn-lims-input' });
      nameInput.value = attr.name;
      nameInput.addEventListener('change', () => { attr.name = nameInput.value.trim(); });
      const suggestIdBtn = row.createEl('button', { text: '🤖', cls: 'tn-btn tn-btn-ghost' });
      suggestIdBtn.setAttribute('title', 'Предложить id по названию (или найти уже существующий атрибут калибровки)');
      suggestIdBtn.addEventListener('click', (e) => {
        e.preventDefault();
        void this.suggestCalibrationAttributeId(idInput, nameInput, attr, methodId, attrs, suggestIdBtn).then(() => onChange());
      });
      const typeSelect = row.createEl('select', { cls: 'tn-lims-select' });
      const typeOptions: Array<[AttributeDataType, string]> = [
        ['text', 'Текст'], ['int', 'Целое число'], ['float', 'Дробное число'], ['date', 'Дата'],
        // "curve" (2026-08-28, WP1) — набор точек x→y (напр. калибровочная кривая
        // расстояние→тепловой поток метода РП), см. renderCurvePointsField.
        ['curve', 'Кривая (точки x→y)'],
      ];
      for (const [val, label] of typeOptions) typeSelect.createEl('option', { attr: { value: val }, text: label });
      typeSelect.value = attr.data_type;
      typeSelect.addEventListener('change', () => { attr.data_type = typeSelect.value as AttributeDataType; onChange(); });
      const delBtn = row.createEl('button', { text: '✖', cls: 'tn-btn tn-btn-ghost' });
      delBtn.addEventListener('click', () => { attrs.splice(idx, 1); onChange(); });
    });
  }

  /** «Форма для испытателя» калибровки — тот же паттерн, что renderOperatorFormRows/
   * renderOperatorFormPreview у обычных результатов, но список атрибутов —
   * CalibrationAttribute (проще MethodAttribute), и системная подсказка — про
   * калибровочные универсальные поля, не про обычные (SYSTEM_PLACEHOLDERS). */
  private renderCalibrationOperatorFormRows(
    container: HTMLElement, fields: OperatorFormField[], attrs: CalibrationAttribute[], onChange: () => void,
  ): void {
    fields.forEach((f, idx) => {
      const row = container.createDiv({ cls: 'tn-lims-method' });
      const rowFlex = row.createDiv({ cls: 'tn-lims-flex' });
      const attrSelect = rowFlex.createEl('select', { cls: 'tn-lims-select' });
      for (const a of attrs) {
        if (!a.id) continue;
        attrSelect.createEl('option', { attr: { value: a.id }, text: a.name || a.id });
      }
      attrSelect.value = f.attribute_id;
      attrSelect.addEventListener('change', () => { f.attribute_id = attrSelect.value; onChange(); });
      const reqLabel = rowFlex.createEl('label', { cls: 'tn-lims-flex' });
      const reqCb = reqLabel.createEl('input', { attr: { type: 'checkbox' } });
      reqCb.checked = f.required;
      reqLabel.createSpan({ text: 'обязательное' });
      reqCb.addEventListener('change', () => { f.required = reqCb.checked; onChange(); });
      const delBtn = rowFlex.createEl('button', { text: '✖', cls: 'tn-btn tn-btn-ghost' });
      delBtn.addEventListener('click', () => { fields.splice(idx, 1); onChange(); });
    });
  }

  private renderCalibrationOperatorFormPreview(
    container: HTMLElement, fields: OperatorFormField[], attrs: CalibrationAttribute[],
  ): void {
    container.empty();
    container.createDiv({ cls: 'tn-lims-meta' }).setText('Всегда в форме (заполняются при каждой калибровке, настраивать не нужно):');
    container.createDiv({ cls: 'tn-lims-flex tn-lims-mb8' }).createSpan({
      text: ['Дата калибровки', ...LimsView.CALIBRATION_SYSTEM_FIELDS].join(', ') + '.',
    });
    if (fields.length === 0) return;
    container.createDiv({ cls: 'tn-lims-meta' }).setText('Предпросмотр — как увидит испытатель:');
    for (const f of fields) {
      const attr = attrs.find(a => a.id === f.attribute_id);
      const row = container.createDiv({ cls: 'tn-lims-flex' });
      row.createSpan({ text: (attr?.name || f.attribute_id) + (f.required ? ' *' : '') });
      const input = row.createEl('input', { attr: { type: 'text', disabled: true }, cls: 'tn-lims-input' });
      input.placeholder = attr?.data_type || '';
    }
  }

  /** Каналы графика "по времени" (kind="timeseries") — фиксированный список под
   * реальную форму письма прибора (mesure_data.channels.channel_1-4/average_temp/
   * derivative, см. extractInstrumentFields в lab-service) — не свободный ввод, чтобы
   * не разойтись с тем, что реально понимает сервер (buildChartSeriesFromTimeseries). */
  private static readonly TIMESERIES_CHANNEL_OPTIONS: Array<[string, string]> = [
    ['channel_1', 'Канал 1'], ['channel_2', 'Канал 2'], ['channel_3', 'Канал 3'], ['channel_4', 'Канал 4'],
    ['average_temp', 'Среднее по каналам'], ['derivative', 'Скорость нарастания'],
  ];

  /** Карточки графиков (блок 3б, chart_configs) — тот же паттерн, что атрибуты/
   * правила классификации. Два несовместимых режима (2026-08-24, см. AGENTS.md
   * "график по датчику"): "по сериям" (обычный — X/Y читаются из значений атрибутов
   * ПОПЕРЁК серий-повторов) и "по времени" (kind="timeseries" — X/Y читаются ИЗ ОДНОГО
   * значения атрибута data_type="timeseries", целого ряда датчика). */
  private renderChartRows(
    container: HTMLElement,
    charts: ChartConfig[],
    attrs: MethodAttribute[],
    onChange: () => void,
  ): void {
    charts.forEach((chart, idx) => {
      const card = container.createDiv({ cls: 'tn-lims-method' });
      const row1 = card.createDiv({ cls: 'tn-lims-flex' });
      const titleInput = row1.createEl('input', { attr: { type: 'text', placeholder: 'Заголовок графика' }, cls: 'tn-lims-input' });
      titleInput.value = chart.title || '';
      titleInput.addEventListener('change', () => { chart.title = titleInput.value.trim() || undefined; });
      row1.createSpan({ text: 'Тип:' });
      const typeSelect = row1.createEl('select', { cls: 'tn-lims-select' });
      for (const [val, label] of [['line', 'Линия'], ['scatter', 'Точки'], ['bar', 'Столбцы']] as Array<[ChartConfig['chart_type'], string]>) {
        typeSelect.createEl('option', { attr: { value: val }, text: label });
      }
      typeSelect.value = chart.chart_type;
      typeSelect.addEventListener('change', () => { chart.chart_type = typeSelect.value as ChartConfig['chart_type']; });
      const delBtn = row1.createEl('button', { text: '✖', cls: 'tn-btn tn-btn-ghost' });
      delBtn.addEventListener('click', () => { charts.splice(idx, 1); onChange(); });

      const row1b = card.createDiv({ cls: 'tn-lims-flex' });
      row1b.createSpan({ text: 'Режим:' });
      const modeSelect = row1b.createEl('select', { cls: 'tn-lims-select' });
      modeSelect.createEl('option', { attr: { value: '' }, text: 'По сериям (атрибут на каждый повтор)' });
      modeSelect.createEl('option', { attr: { value: 'timeseries' }, text: 'По времени (весь ряд датчика)' });
      modeSelect.value = chart.kind || '';

      const bodyEl = card.createDiv();
      const redrawBody = (): void => {
        bodyEl.empty();
        if (chart.kind === 'timeseries') {
          this.renderTimeseriesChartBody(bodyEl, chart, attrs);
        } else {
          this.renderSeriesChartBody(bodyEl, chart, attrs);
        }
      };
      modeSelect.addEventListener('change', () => {
        chart.kind = modeSelect.value === 'timeseries' ? 'timeseries' : undefined;
        redrawBody();
      });

      // Оси: явный список "Название оси Х/Y1/Y2" + поле ввода название, чтобы не
      // гадать по placeholder'у, какая подпись к какой оси относится (жалоба
      // пользователя, 2026-08-24 — раньше это была одна безымянная строка полей
      // "Подпись оси X"/"Подпись оси Y", а подпись Y2 вообще пряталась в другом
      // месте, внутри режима "по времени"). Тут же — настройка шкалы деления
      // каждой оси (начало отсчёта + шаг, тот же прямой запрос пользователя),
      // раз уж это тоже настройка оси и должно быть рядом, а не в отдельном месте.
      const axesEl = card.createDiv({ cls: 'tn-lims-mt8' });
      axesEl.createDiv({ cls: 'tn-lims-meta' }).setText('Оси:');
      this.renderAxisSettingsRow(axesEl, 'Название оси X',
        () => chart.x_label, (v: string | undefined) => { chart.x_label = v; },
        () => chart.x_axis_min, (v: number | undefined) => { chart.x_axis_min = v; },
        () => chart.x_axis_step, (v: number | undefined) => { chart.x_axis_step = v; });
      this.renderAxisSettingsRow(axesEl, 'Название оси Y1',
        () => chart.y_label, (v: string | undefined) => { chart.y_label = v; },
        () => chart.y_axis_min, (v: number | undefined) => { chart.y_axis_min = v; },
        () => chart.y_axis_step, (v: number | undefined) => { chart.y_axis_step = v; });
      this.renderAxisSettingsRow(axesEl, 'Название оси Y2 (если используется)',
        () => chart.y2_label, (v: string | undefined) => { chart.y2_label = v; },
        () => chart.y2_axis_min, (v: number | undefined) => { chart.y2_axis_min = v; },
        () => chart.y2_axis_step, (v: number | undefined) => { chart.y2_axis_step = v; });

      redrawBody();
    });
  }

  /** Одна строка настройки оси графика — явно подписанное название оси + шкала
   * деления (начало отсчёта/шаг, оба опциональны — пусто значит "автоматически",
   * см. lab-service/charts.go resolveAxisTicks). caption делает однозначным, к
   * какой оси относится строка (2026-08-24, жалоба пользователя на прежний вид —
   * поля без подписи, различимые только по placeholder'у). */
  private renderAxisSettingsRow(
    container: HTMLElement,
    caption: string,
    getLabel: () => string | undefined, setLabel: (v: string | undefined) => void,
    getMin: () => number | undefined, setMin: (v: number | undefined) => void,
    getStep: () => number | undefined, setStep: (v: number | undefined) => void,
  ): void {
    const row = container.createDiv({ cls: 'tn-lims-flex' });
    row.createSpan({ text: `${caption}:`, cls: 'tn-lims-meta' });
    const labelInput = row.createEl('input', { attr: { type: 'text', placeholder: 'подпись' }, cls: 'tn-lims-input' });
    labelInput.value = getLabel() || '';
    labelInput.addEventListener('change', () => { setLabel(labelInput.value.trim() || undefined); });
    row.createSpan({ text: 'начало отсчёта:', cls: 'tn-lims-meta' });
    const minInput = row.createEl('input', { attr: { type: 'number', placeholder: 'авто', step: 'any' }, cls: 'tn-lims-input' });
    const curMin = getMin();
    minInput.value = curMin !== undefined ? String(curMin) : '';
    minInput.addEventListener('change', () => {
      const v = minInput.value.trim();
      setMin(v === '' ? undefined : Number(v));
    });
    row.createSpan({ text: 'шаг деления:', cls: 'tn-lims-meta' });
    const stepInput = row.createEl('input', { attr: { type: 'number', placeholder: 'авто', step: 'any', min: '0' }, cls: 'tn-lims-input' });
    const curStep = getStep();
    stepInput.value = curStep !== undefined ? String(curStep) : '';
    stepInput.addEventListener('change', () => {
      const v = stepInput.value.trim();
      setStep(v === '' ? undefined : Number(v));
    });
  }

  /** Тело карточки графика "по сериям" (обычный режим, kind не задан) — Ось X +
   * список рядов, поведение не изменилось относительно версии до режима "по времени". */
  private renderSeriesChartBody(bodyEl: HTMLElement, chart: ChartConfig, attrs: MethodAttribute[]): void {
    const row2 = bodyEl.createDiv({ cls: 'tn-lims-flex' });
    row2.createSpan({ text: 'Ось X:' });
    const xSelect = row2.createEl('select', { cls: 'tn-lims-select' });
    xSelect.createEl('option', { attr: { value: '' }, text: '— номер серии —' });
    for (const a of attrs) {
      if (!a.id || a.data_type === 'timeseries' || a.data_type === 'instrument_hash') continue;
      xSelect.createEl('option', { attr: { value: a.id }, text: a.name || a.id });
    }
    xSelect.value = chart.x_column || '';
    xSelect.addEventListener('change', () => { chart.x_column = xSelect.value || undefined; });

    bodyEl.createDiv({ cls: 'tn-lims-meta' }).setText('Ряды:');
    const seriesListEl = bodyEl.createDiv();
    const redrawSeries = () => {
      seriesListEl.empty();
      chart.series_config.forEach((sc, sIdx) => {
        const sRow = seriesListEl.createDiv({ cls: 'tn-lims-flex' });
        const srcSelect = sRow.createEl('select', { cls: 'tn-lims-select' });
        srcSelect.createEl('option', { attr: { value: '' }, text: '— источник —' });
        for (const a of attrs) {
          if (!a.id || a.data_type === 'timeseries' || a.data_type === 'instrument_hash') continue; // не скаляр — сюда не годится
          srcSelect.createEl('option', { attr: { value: a.id }, text: a.name || a.id });
        }
        srcSelect.value = sc.source_param;
        srcSelect.addEventListener('change', () => { sc.source_param = srcSelect.value; });
        const sLabelInput = sRow.createEl('input', { attr: { type: 'text', placeholder: 'Подпись ряда' }, cls: 'tn-lims-input' });
        sLabelInput.value = sc.label || '';
        sLabelInput.addEventListener('change', () => { sc.label = sLabelInput.value.trim() || undefined; });
        const sDelBtn = sRow.createEl('button', { text: '✖', cls: 'tn-btn tn-btn-ghost' });
        sDelBtn.addEventListener('click', () => { chart.series_config.splice(sIdx, 1); redrawSeries(); });
      });
    };
    redrawSeries();
    const addSeriesBtn = bodyEl.createEl('button', { text: '➕ Ряд', cls: 'tn-btn tn-btn-ghost' });
    addSeriesBtn.addEventListener('click', () => { chart.series_config.push({ source_param: '' }); redrawSeries(); });
  }

  /** Тело карточки графика "по времени" (kind="timeseries", 2026-08-24) — список
   * НЕЗАВИСИМЫХ рядов (timeseries_series): каждый со своим источником (атрибут
   * data_type="timeseries"), каналом и осью — не общий источник+канал на весь график,
   * чтобы можно было наложить ряды из РАЗНЫХ атрибутов (см. TimeseriesSeriesConfig,
   * прямой запрос пользователя учесть случай "пары X-Y не совпадают"). См.
   * lab-service/charts.go buildChartSeriesFromTimeseries — ровно это поле он читает. */
  private renderTimeseriesChartBody(bodyEl: HTMLElement, chart: ChartConfig, attrs: MethodAttribute[]): void {
    const timeseriesAttrs = attrs.filter(a => a.data_type === 'timeseries' && a.id);
    if (!chart.timeseries_series) chart.timeseries_series = [];
    if (timeseriesAttrs.length === 0) {
      bodyEl.createDiv({ cls: 'tn-lims-meta' }).setText(
        'Нет ни одного атрибута с типом "Временной ряд" — сначала заведите такой атрибут выше.',
      );
    }

    bodyEl.createDiv({ cls: 'tn-lims-meta' }).setText(
      'Ряды (у каждого свой источник и канал — можно совмещать разные приборы; "Вторая ось" — для рядов другого масштаба, напр. производная поверх температуры):',
    );
    const listEl = bodyEl.createDiv();
    const redraw = (): void => {
      listEl.empty();
      chart.timeseries_series!.forEach((spec, idx) => {
        const row = listEl.createDiv({ cls: 'tn-lims-flex' });
        const srcSelect = row.createEl('select', { cls: 'tn-lims-select' });
        srcSelect.createEl('option', { attr: { value: '' }, text: '— источник —' });
        for (const a of timeseriesAttrs) {
          srcSelect.createEl('option', { attr: { value: a.id }, text: a.name || a.id });
        }
        srcSelect.value = spec.source_param;
        srcSelect.addEventListener('change', () => { spec.source_param = srcSelect.value; });

        const chSelect = row.createEl('select', { cls: 'tn-lims-select' });
        chSelect.createEl('option', { attr: { value: '' }, text: '— канал —' });
        for (const [key, label] of LimsView.TIMESERIES_CHANNEL_OPTIONS) {
          chSelect.createEl('option', { attr: { value: key }, text: label });
        }
        chSelect.value = spec.channel;
        chSelect.addEventListener('change', () => { spec.channel = chSelect.value; });

        const labelInput = row.createEl('input', { attr: { type: 'text', placeholder: 'Подпись в легенде (опц.)' }, cls: 'tn-lims-input' });
        labelInput.value = spec.label || '';
        labelInput.addEventListener('change', () => { spec.label = labelInput.value.trim() || undefined; });

        const axisSelect = row.createEl('select', { cls: 'tn-lims-select' });
        axisSelect.createEl('option', { attr: { value: '' }, text: 'Основная ось' });
        axisSelect.createEl('option', { attr: { value: 'y2' }, text: 'Вторая ось' });
        axisSelect.value = spec.axis || '';
        axisSelect.addEventListener('change', () => { spec.axis = axisSelect.value === 'y2' ? 'y2' : undefined; });

        const delBtn = row.createEl('button', { text: '✖', cls: 'tn-btn tn-btn-ghost' });
        delBtn.addEventListener('click', () => { chart.timeseries_series!.splice(idx, 1); redraw(); });
      });
    };
    redraw();
    const addBtn = bodyEl.createEl('button', { text: '➕ Ряд', cls: 'tn-btn tn-btn-ghost' });
    addBtn.addEventListener('click', () => {
      chart.timeseries_series!.push({ source_param: '', channel: '' });
      redraw();
    });

    // подпись/шкала второй оси — теперь общая строка "Оси:" в renderChartRows
    // (видна независимо от режима, 2026-08-24), здесь отдельного поля не нужно.
  }

  /** Валидация графиков перед сохранением. Представление (блоки форматированного
   * текста) не валидируется структурно — это свободный текст, устаревшая ссылка
   * на атрибут в плейсхолдере просто резолвится в пустую строку при рендере,
   * не является ошибкой сохранения. */
  private validateCharts(charts: ChartConfig[]): string | null {
    for (const c of charts) {
      if (c.kind === 'timeseries') {
        if (!c.timeseries_series || c.timeseries_series.length === 0) {
          return `График «${c.title || c.id}»: добавьте хотя бы один ряд`;
        }
        for (const spec of c.timeseries_series) {
          if (!spec.source_param) return `График «${c.title || c.id}»: укажите источник для каждого ряда`;
          if (!spec.channel) return `График «${c.title || c.id}»: укажите канал для каждого ряда`;
        }
        continue;
      }
      if (c.series_config.length === 0) return `График «${c.title || c.id}»: добавьте хотя бы один ряд`;
      for (const sc of c.series_config) {
        if (!sc.source_param.trim()) return `График «${c.title || c.id}»: укажите источник для каждого ряда`;
      }
    }
    return null;
  }

  /** Рисует строки атрибутов метода (блок 1) — одна строка = все свойства ОДНОГО
   * атрибута (единый tn-lims-flex, без разбивки на подблоки). Мутирует attrs
   * "на месте"; onChange — полная перерисовка списка (нужна при переключении
   * fill_method/level, которые меняют набор видимых полей строки). */
  private renderAttributeRows(
    container: HTMLElement,
    attrs: MethodAttribute[],
    methodId: number,
    determinableIndicators: string[],
    onChange: () => void,
  ): void {
    attrs.forEach((attr, idx) => {
      const row = container.createDiv({ cls: 'tn-lims-method tn-lims-flex' });
      const idInput = row.createEl('input', { attr: { type: 'text', placeholder: 'id (напр. comb_length_1)' }, cls: 'tn-lims-input' });
      idInput.value = attr.id;
      idInput.addEventListener('change', () => { attr.id = idInput.value.trim(); onChange(); });
      const nameInput = row.createEl('input', { attr: { type: 'text', placeholder: 'Название' }, cls: 'tn-lims-input' });
      nameInput.value = attr.name;
      nameInput.addEventListener('change', () => { attr.name = nameInput.value.trim(); });
      const suggestIdBtn = row.createEl('button', { text: '🤖', cls: 'tn-btn tn-btn-ghost' });
      suggestIdBtn.setAttribute('title', 'Предложить id по названию (или найти уже существующий атрибут)');
      suggestIdBtn.addEventListener('click', (e) => {
        e.preventDefault();
        void this.suggestAttributeId(idInput, nameInput, attr, methodId, attrs, suggestIdBtn).then(() => onChange());
      });
      const subSupBtn = row.createEl('button', { text: 'x²', cls: 'tn-btn tn-btn-ghost' });
      subSupBtn.setAttribute('title', 'Вставить надстрочный/подстрочный символ в название (напр. CO₂, м³)');
      subSupBtn.addEventListener('click', (e) => { e.preventDefault(); toggleSubSupPalette(row, nameInput); });

      const typeSelect = row.createEl('select', { cls: 'tn-lims-select' });
      const typeOptions: Array<[AttributeDataType, string]> = [
        ['text', 'Текст'], ['int', 'Целое число'], ['float', 'Дробное число'],
        ['date', 'Дата'], ['time', 'Время'], ['boolean', 'Да/Нет'], ['select', 'Выбор из списка'],
        ['photo', 'Фотография'], ['event_log', 'Лог наблюдений (событие+время)'],
        ['timeseries', 'Временной ряд (для графика)'],
        ['instrument_hash', 'Хэш прибора (одноразовый, из QR внешнего прибора)'],
      ];
      for (const [val, label] of typeOptions) typeSelect.createEl('option', { attr: { value: val }, text: label });
      typeSelect.value = attr.data_type;
      typeSelect.addEventListener('change', () => {
        attr.data_type = typeSelect.value as AttributeDataType;
        // Редраунт нужен, чтобы показать/убрать редактор опций ниже
        // (2026-08-28, WP3c) — раньше data_type ни на что в строке не влиял,
        // onChange() не вызывался.
        onChange();
      });

      const fillSelect = row.createEl('select', { cls: 'tn-lims-select' });
      const fillOptions: Array<[AttributeFillMethod, string]> = [
        ['manual', 'Ручной ввод'], ['instrument', 'Данные прибора'], ['calculated', 'Расчёт'],
        ['classification', 'Правила классификации'],
      ];
      for (const [val, label] of fillOptions) fillSelect.createEl('option', { attr: { value: val }, text: label });
      fillSelect.value = attr.fill_method;
      fillSelect.addEventListener('change', () => {
        // Чистим поля предыдущего способа заполнения (2026-08-23) — раньше
        // .formula/.aggregation оставались в атрибуте после переключения
        // fill_method, просто скрытые из вида; сервер их больше не подхватывает
        // молча (см. deriveFormulasFromAttributes, lab-service), но оставлять
        // невидимые устаревшие данные в конфиге — источник путаницы при
        // повторном открытии/экспорте, поэтому чистим и здесь.
        const next = fillSelect.value as AttributeFillMethod;
        if (next !== 'calculated') attr.formula = undefined;
        if (next === 'calculated' || next === 'classification') attr.aggregation = undefined;
        attr.fill_method = next;
        onChange();
      });

      const levelSelect = row.createEl('select', { cls: 'tn-lims-select' });
      const levelOptions: Array<[AttributeLevel, string]> = [
        ['experiment', 'Данные эксперимента'], ['aggregated', 'Агрегированные результаты'],
      ];
      for (const [val, label] of levelOptions) levelSelect.createEl('option', { attr: { value: val }, text: label });
      levelSelect.value = attr.level;
      levelSelect.addEventListener('change', () => { attr.level = levelSelect.value as AttributeLevel; onChange(); });

      if (attr.fill_method === 'calculated') {
        const formulaInput = row.createEl('input', {
          attr: { type: 'text', placeholder: 'Формула (DSL, на основе атрибутов метода)' },
          cls: 'tn-lims-input',
        });
        formulaInput.value = attr.formula || '';
        formulaInput.addEventListener('change', () => { attr.formula = formulaInput.value; });
        const aiBtn = row.createEl('button', { text: '🤖 ИИ', cls: 'tn-btn tn-btn-ghost' });
        aiBtn.addEventListener('click', () => this.openAiFormulaAssist(row, attrs, determinableIndicators, formulaInput, attr));
      } else if (attr.fill_method === 'classification') {
        row.createSpan({ cls: 'tn-lims-meta', text: 'значение пишет правило классификации (см. блок «Правила классификации» ниже)' });
      } else if (attr.level === 'aggregated') {
        row.createSpan({ text: 'по:' });
        const sourceSelect = row.createEl('select', { cls: 'tn-lims-select' });
        sourceSelect.createEl('option', { attr: { value: '' }, text: '— атрибут —' });
        for (const other of attrs) {
          if (other === attr || other.level !== 'experiment' || !other.id) continue;
          sourceSelect.createEl('option', { attr: { value: other.id }, text: other.name || other.id });
        }
        sourceSelect.value = attr.aggregation?.source || '';
        const methodSelect = row.createEl('select', { cls: 'tn-lims-select' });
        // any/all (2026-08-25) — для текстовых Да/Нет-полей (напр. burning_drops):
        // числовые среднее/минимум/максимум для них не имеют смысла (реальный
        // инцидент — заявка 287/2026, см. AGENTS.md); прямой запрос пользователя —
        // "если будет выбор 'Да если хоть в одной серии Да' и 'Нет, если хоть в
        // одной серии Нет' — это было бы удобно".
        const aggMethodOptions: Array<[AttributeAggregation['method'], string]> = [
          ['avg', 'среднему'], ['min', 'минимальному'], ['max', 'максимальному'],
          ['any', '"Да", если хоть одна серия "Да"'], ['all', '"Нет", если хоть одна серия "Нет"'],
        ];
        for (const [val, label] of aggMethodOptions) methodSelect.createEl('option', { attr: { value: val }, text: label });
        methodSelect.value = attr.aggregation?.method || 'avg';
        const syncAggregation = () => {
          attr.aggregation = sourceSelect.value
            ? { source: sourceSelect.value, method: methodSelect.value as AttributeAggregation['method'] }
            : undefined;
        };
        sourceSelect.addEventListener('change', syncAggregation);
        methodSelect.addEventListener('change', syncAggregation);
      }

      // Список опций (2026-08-28, WP3c) — только data_type="select"; независим
      // от fill_method/level выше (обычный вручную вводимый select-атрибут).
      if (attr.data_type === 'select') {
        this.renderSelectOptionsEditor(row, attr);
      }

      const synBtn = row.createEl('button', { text: '🔗 синонимы', cls: 'tn-btn tn-btn-ghost' });
      synBtn.addEventListener('click', () => this.toggleSynonymsPanel(row, attr));

      const delBtn = row.createEl('button', { text: '✖', cls: 'tn-btn tn-btn-ghost' });
      delBtn.addEventListener('click', () => { attrs.splice(idx, 1); onChange(); });
    });
  }

  /** Список вариантов select-атрибута (2026-08-28, WP3c) — add/remove строк
   * текста, тот же паттерн, что у точек калибровочной кривой/колонок таблицы
   * результатов. Не входит в общий редраунт renderAttributeRows (не нужен
   * drag-reorder — порядок опций не принципиален для select), обновляет
   * `attr.options` напрямую по месту без внешнего onChange. */
  private renderSelectOptionsEditor(container: HTMLElement, attr: MethodAttribute): void {
    if (!attr.options) attr.options = [];
    const wrap = container.createDiv({ cls: 'tn-lims-select-options' });
    wrap.createDiv({ cls: 'tn-lims-meta' }).setText('Варианты выбора:');
    const listEl = wrap.createDiv();
    const redraw = (): void => {
      listEl.empty();
      attr.options!.forEach((opt, i) => {
        const optRow = listEl.createDiv({ cls: 'tn-lims-flex' });
        const optInput = optRow.createEl('input', { attr: { type: 'text' }, cls: 'tn-lims-input' });
        optInput.value = opt;
        optInput.addEventListener('change', () => { attr.options![i] = optInput.value.trim(); });
        const rmBtn = optRow.createEl('button', { text: '✖', cls: 'tn-btn tn-btn-ghost' });
        rmBtn.addEventListener('click', () => { attr.options!.splice(i, 1); redraw(); });
      });
    };
    redraw();
    const addRow = wrap.createDiv({ cls: 'tn-lims-flex' });
    const newOptInput = addRow.createEl('input', { attr: { type: 'text', placeholder: 'новый вариант' }, cls: 'tn-lims-input' });
    const addBtn = addRow.createEl('button', { text: '➕ Вариант', cls: 'tn-btn tn-btn-ghost' });
    addBtn.addEventListener('click', () => {
      const v = newOptInput.value.trim();
      if (!v) return;
      attr.options!.push(v);
      newOptInput.value = '';
      redraw();
    });
  }

  /** Панель синонимов атрибута (2026-08-21): альтернативные raw-имена поля из
   * legacy email-импорта (десктопная ЛИМС) — позволяет называть атрибут как удобно
   * в конфигураторе без оглядки на то, как поле называется в старых письмах;
   * соответствие используется при разборе писем (resolveResultKey,
   * email_ingest.go) раньше глобальных canonicalFieldNames/knownRawFields —
   * теперь это путь ручного `fetch-mail` (автоматический приём результатов
   * с 2026-11-19 отключён). */
  private toggleSynonymsPanel(row: HTMLElement, attr: MethodAttribute): void {
    const existing = row.querySelector('.tn-lims-synonyms');
    if (existing) { existing.remove(); return; }
    const panel = row.createDiv({ cls: 'tn-lims-synonyms tn-lims-series-form' });
    panel.createDiv({ cls: 'tn-lims-meta' }).setText(
      'Синонимы — альтернативные имена этого поля в старых письмах/десктопной ЛИМС, через запятую (напр. flam_time):',
    );
    const input = panel.createEl('input', {
      attr: { type: 'text', placeholder: 'flam_time, old_field_name' },
      cls: 'tn-lims-input',
    });
    input.value = (attr.synonyms || []).join(', ');
    input.addEventListener('change', () => {
      const list = input.value.split(',').map(s => s.trim()).filter(Boolean);
      attr.synonyms = list.length > 0 ? list : undefined;
    });
  }

  /** Сводка уже существующих атрибутов для контекста ИИ (переиспользование по
   * смыслу вместо изобретения дублей) — атрибуты ЭТОГО метода (currentAttrs, если
   * передан) + атрибуты ВСЕХ ДРУГИХ методов системы, без дублей id. currentAttrs
   * не обязателен: черновик из стандарта (блок «Импортировать из стандарта»)
   * заменяет текущие атрибуты целиком, поэтому им незачем фигурировать как
   * «уже существующие». methodConfigOf нормализует input_parameters — напрямую
   * m.input_parameters трогать нельзя: сервер может быть старее фронтенда (см.
   * AGENTS.md) и вообще не отдавать это поле. */
  private collectExistingAttributeSummaries(methodId: number, currentAttrs: MethodAttribute[]): ExistingAttributeSummary[] {
    const seenIds = new Set<string>();
    const out: ExistingAttributeSummary[] = [];
    for (const a of currentAttrs) {
      if (!a.id || seenIds.has(a.id)) continue;
      seenIds.add(a.id);
      out.push({ id: a.id, name: a.name, data_type: a.data_type, fill_method: a.fill_method, level: a.level });
    }
    for (const m of this.plugin.methods) {
      if (m.id === methodId) continue;
      for (const a of this.methodConfigOf(m.id).input_parameters) {
        if (!a.id || seenIds.has(a.id)) continue;
        seenIds.add(a.id);
        out.push({ id: a.id, name: a.name, data_type: a.data_type, fill_method: a.fill_method, level: a.level });
      }
    }
    return out;
  }

  /** Значок-помощник в строке атрибута (2026-08-22, перенесено из общей панели
   * списка по просьбе пользователя): по уже введённому пользовательскому названию
   * атрибута (nameInput) ищет среди уже существующих атрибутов (этого и других
   * методов) смыслово подходящий — если нашёлся, копирует его id как есть (эффект
   * переиспользования: та же величина под тем же id); иначе просит ИИ предложить
   * новый id (перевод смысла на английский, не транслитерация). Меняет ТОЛЬКО
   * idInput/attr.id — остальные поля строки пользователь заполняет сам. */
  private async suggestAttributeId(
    idInput: HTMLInputElement,
    nameInput: HTMLInputElement,
    attr: MethodAttribute,
    methodId: number,
    attrs: MethodAttribute[],
    btn: HTMLButtonElement,
  ): Promise<void> {
    const name = nameInput.value.trim();
    if (!name) { new Notice('Сначала введите название атрибута'); return; }
    btn.disabled = true;
    try {
      const existingAttributes = this.collectExistingAttributeSummaries(methodId, attrs);
      const { matched, drafted } = await this.plugin.llmAssist.suggestAttributesFromNames([name], existingAttributes);
      if (matched.length > 0) {
        const ex = matched[0].existing;
        idInput.value = ex.id;
        attr.id = ex.id;
        new Notice(`Уже есть такой атрибут: «${ex.name}» (${ex.id}) — id скопирован`);
      } else if (drafted.length > 0) {
        idInput.value = drafted[0].id;
        attr.id = drafted[0].id;
        new Notice(`Предложен новый id: ${drafted[0].id}`);
      } else {
        new Notice('Не удалось предложить id — попробуйте переформулировать название');
      }
    } catch (e: unknown) {
      console.error('ЛИМС: ошибка подбора id атрибута:', e);
      new Notice(`Ошибка ИИ-помощника: ${errorMessage(e)}`);
    } finally {
      btn.disabled = false;
    }
  }

  /** Атрибуты калибровки других методов — тот же принцип переиспользования по
   * смыслу, что у collectExistingAttributeSummaries (обычные атрибуты метода),
   * но свой, отдельный список: калибровочный атрибут "Отклонение" одного метода
   * не должно путать с обычным измеряемым показателем метода при подборе ИИ.
   * fill_method/level у CalibrationAttribute нет вовсе (см. тип) — передаются
   * пустой строкой, ExistingAttributeSummary их не требует строго типизированными. */
  private collectExistingCalibrationAttributeSummaries(
    methodId: number, currentAttrs: CalibrationAttribute[],
  ): ExistingAttributeSummary[] {
    const seenIds = new Set<string>();
    const out: ExistingAttributeSummary[] = [];
    for (const a of currentAttrs) {
      if (!a.id || seenIds.has(a.id)) continue;
      seenIds.add(a.id);
      out.push({ id: a.id, name: a.name, data_type: a.data_type, fill_method: '', level: '' });
    }
    for (const m of this.plugin.methods) {
      if (m.id === methodId) continue;
      for (const a of this.methodConfigOf(m.id).calibration_attributes) {
        if (!a.id || seenIds.has(a.id)) continue;
        seenIds.add(a.id);
        out.push({ id: a.id, name: a.name, data_type: a.data_type, fill_method: '', level: '' });
      }
    }
    return out;
  }

  /** Значок-помощник в строке атрибута калибровки — тот же паттерн, что
   * suggestAttributeId у обычных атрибутов метода (переиспользует тот же
   * серверный вызов suggestAttributesFromNames: он не завязан на fill_method/
   * level строго, только на id/name/data_type для сопоставления по смыслу).
   * Драфт может прийти с fill_method/level, не имеющими смысла для калибровки —
   * они игнорируются, копируется только id. */
  private async suggestCalibrationAttributeId(
    idInput: HTMLInputElement,
    nameInput: HTMLInputElement,
    attr: CalibrationAttribute,
    methodId: number,
    attrs: CalibrationAttribute[],
    btn: HTMLButtonElement,
  ): Promise<void> {
    const name = nameInput.value.trim();
    if (!name) { new Notice('Сначала введите название атрибута'); return; }
    btn.disabled = true;
    try {
      const existingAttributes = this.collectExistingCalibrationAttributeSummaries(methodId, attrs);
      const { matched, drafted } = await this.plugin.llmAssist.suggestAttributesFromNames([name], existingAttributes);
      if (matched.length > 0) {
        const ex = matched[0].existing;
        idInput.value = ex.id;
        attr.id = ex.id;
        new Notice(`Уже есть такой атрибут калибровки: «${ex.name}» (${ex.id}) — id скопирован`);
      } else if (drafted.length > 0) {
        idInput.value = drafted[0].id;
        attr.id = drafted[0].id;
        new Notice(`Предложен новый id: ${drafted[0].id}`);
      } else {
        new Notice('Не удалось предложить id — попробуйте переформулировать название');
      }
    } catch (e: unknown) {
      console.error('ЛИМС: ошибка подбора id атрибута калибровки:', e);
      new Notice(`Ошибка ИИ-помощника: ${errorMessage(e)}`);
    } finally {
      btn.disabled = false;
    }
  }

  /** Мини-панель ИИ-помощника (блок 1): описание задачи от лаборанта → предложенное
   * DSL-выражение показывается для правки/подтверждения — НИКОГДА не вставляется в
   * поле формулы автоматически, только по явному действию пользователя. Панель
   * появляется под строкой атрибута (не часть самой строки — это инструмент, не
   * настройка). */
  private openAiFormulaAssist(
    row: HTMLElement,
    attrs: MethodAttribute[],
    determinableIndicators: string[],
    formulaInput: HTMLInputElement,
    attr: MethodAttribute,
  ): void {
    const existingPanel = row.querySelector('.tn-lims-ai-assist');
    if (existingPanel) { existingPanel.remove(); return; }
    const panel = row.createDiv({ cls: 'tn-lims-ai-assist tn-lims-series-form' });
    panel.createDiv({ cls: 'tn-lims-meta' }).setText('Опишите, что должна вычислять формула:');
    const descArea = panel.createEl('textarea', { cls: 'tn-lims-input' });
    descArea.rows = 2;
    const resultArea = panel.createEl('textarea', { cls: 'tn-lims-input' });
    resultArea.rows = 2;
    resultArea.disabled = true;
    resultArea.placeholder = 'Здесь появится предложенная формула';
    const btnRow = panel.createDiv({ cls: 'tn-lims-flex' });
    const askBtn = btnRow.createEl('button', { text: '🤖 Предложить формулу', cls: 'tn-btn tn-btn-primary' });
    const insertBtn = btnRow.createEl('button', { text: '↳ Вставить в формулу', cls: 'tn-btn tn-btn-ghost' });
    insertBtn.style.display = 'none';
    askBtn.addEventListener('click', async () => {
      if (!descArea.value.trim()) { new Notice('Опишите задачу для ИИ'); return; }
      askBtn.disabled = true;
      try {
        const suggestion = await this.plugin.llmAssist.suggestFormula(descArea.value.trim(), attrs, determinableIndicators);
        resultArea.value = suggestion;
        insertBtn.style.display = '';
      } catch (e: unknown) {
        new Notice(`Ошибка ИИ-помощника: ${errorMessage(e)}`);
      } finally {
        askBtn.disabled = false;
      }
    });
    insertBtn.addEventListener('click', () => {
      // Раньше это меняло только видимый текст поля (formulaInput.value) — не
      // сам attr.formula, который читает валидация/сохранение (он обновляется
      // только по DOM-событию 'change', а после программной вставки такое
      // событие не возникает без блюра/повторного фокуса поля). Внешне формула
      // выглядела вставленной, но «Сохранить» отвергал атрибут как без формулы.
      // 2026-08-22, обнаружено пользователем.
      formulaInput.value = resultArea.value;
      attr.formula = resultArea.value;
      panel.remove();
    });
  }

  /** Рисует строки правил классификации (блок 2, 2026-08-22v3 — по прямой правке
   * пользователя: убрана «нефункциональная» строка результата/агрегации, и из
   * самой схемы условий убрано упоминание конкретных атрибутов — «Если [знак] Б
   * (И/ИЛИ …), то показатель» — ОДНА схема на всё правило (список ВЕТОК,
   * порядок важен, ветка без условий = безусловное «Иначе»). Ниже — динамическая
   * таблица «Оцениваемый атрибут» / «Куда записать результат оценки»: эта же
   * схема условий применяется ПО ОТДЕЛЬНОСТИ к каждой строке (пользователь:
   * «прогоняем оба списка через циклы») — можно оценивать сразу несколько
   * атрибутов одним и тем же набором условий. Свод по нескольким сериям убран
   * целиком (по прямой правке пользователя) — значение атрибута всегда берётся
   * из текущей записи как есть. */
  private renderClassificationRows(
    container: HTMLElement,
    rules: ClassificationRule[],
    attrs: MethodAttribute[],
    determinableIndicators: string[],
    onChange: () => void,
  ): void {
    rules.forEach((rule, idx) => {
      const card = container.createDiv({ cls: 'tn-lims-method' });
      const topRow = card.createDiv({ cls: 'tn-lims-flex' });
      const delBtn = topRow.createEl('button', { text: '✖ правило', cls: 'tn-btn tn-btn-ghost' });
      delBtn.addEventListener('click', () => { rules.splice(idx, 1); onChange(); });

      card.createDiv({ cls: 'tn-lims-meta' }).setText(
        'Ветки «Если…» проверяются по порядку сверху вниз, первая совпавшая — результат. ' +
        'Ветка «Иначе» — без условий, срабатывает всегда (обычно последняя). ' +
        'Эта схема условий применяется отдельно к каждой строке таблицы ниже.',
      );
      this.renderBranchRows(card, rule, attrs, determinableIndicators);
      this.renderSubjectRows(card, rule, attrs);
    });
  }

  /** Список веток одного правила (переменной длины, порядок важен — см. ▲▼). Каждая
   * ветка — явное «Если [clause] (И/ИЛИ [clause] …) → [показатель]» либо «Иначе →
   * [показатель]» (пустой список clauses). Левая часть каждого clause — НЕЯВНАЯ
   * (текущий оцениваемый атрибут из таблицы subjects), поэтому здесь только
   * оператор + «сравнить с». */
  private renderBranchRows(
    card: HTMLElement,
    rule: ClassificationRule,
    attrs: MethodAttribute[],
    determinableIndicators: string[],
  ): void {
    const list = card.createDiv();
    let redraw: () => void;
    redraw = () => {
      list.empty();
      rule.branches.forEach((branch, i) => {
        const branchBox = list.createDiv({ cls: 'tn-lims-method' });
        const topRow = branchBox.createDiv({ cls: 'tn-lims-flex' });
        const upBtn = topRow.createEl('button', { text: '▲', cls: 'tn-btn tn-btn-ghost' });
        upBtn.disabled = i === 0;
        upBtn.addEventListener('click', () => {
          [rule.branches[i - 1], rule.branches[i]] = [rule.branches[i], rule.branches[i - 1]];
          redraw();
        });
        const downBtn = topRow.createEl('button', { text: '▼', cls: 'tn-btn tn-btn-ghost' });
        downBtn.disabled = i === rule.branches.length - 1;
        downBtn.addEventListener('click', () => {
          [rule.branches[i], rule.branches[i + 1]] = [rule.branches[i + 1], rule.branches[i]];
          redraw();
        });
        const delBranchBtn = topRow.createEl('button', { text: '✖ ветку', cls: 'tn-btn tn-btn-ghost' });
        delBranchBtn.addEventListener('click', () => { rule.branches.splice(i, 1); redraw(); });

        const clauses = branch.clauses || [];
        if (clauses.length === 0) {
          topRow.createEl('strong', { text: 'Иначе' });
        } else {
          branchBox.createEl('strong', { text: 'Если' });
          const clausesEl = branchBox.createDiv();
          clauses.forEach((clause, ci) => {
            const clauseRow = clausesEl.createDiv({ cls: 'tn-lims-flex' });
            if (ci === 0) {
              clauseRow.createSpan({ cls: 'tn-lims-meta', text: '' });
            } else {
              const joinSelect = clauseRow.createEl('select', { cls: 'tn-lims-select' });
              joinSelect.createEl('option', { attr: { value: 'and' }, text: 'И' });
              joinSelect.createEl('option', { attr: { value: 'or' }, text: 'ИЛИ' });
              joinSelect.value = branch.join || 'and';
              joinSelect.addEventListener('change', () => {
                branch.join = joinSelect.value === 'or' ? 'or' : 'and';
                redraw();
              });
            }
            const opSelect = clauseRow.createEl('select', { cls: 'tn-lims-select' });
            for (const [val, label] of COMPARISON_OPERATOR_OPTIONS) opSelect.createEl('option', { attr: { value: val }, text: label });
            opSelect.value = clause.operator;
            opSelect.addEventListener('change', () => { clause.operator = opSelect.value as ComparisonOperator; });
            // Защита от повреждённых/устаревших данных: у метода "ГВ" нашлось
            // условие без compare_to (или с некорректным kind), что валило весь
            // рендер конфигуратора (Cannot read properties of undefined (reading
            // 'kind')) — самоисправляем на литерал по умолчанию, чтобы окно
            // открывалось, а не падало целиком из-за одного повреждённого правила.
            if (!clause.compare_to || !clause.compare_to.kind) {
              clause.compare_to = { kind: 'literal', value: '' };
            }
            this.renderOperandEditor(clauseRow, clause.compare_to, attrs);
            const delClauseBtn = clauseRow.createEl('button', { text: '✖', cls: 'tn-btn tn-btn-ghost' });
            delClauseBtn.addEventListener('click', () => { clauses.splice(ci, 1); redraw(); });
          });
          const addClauseRow = branchBox.createDiv({ cls: 'tn-lims-flex' });
          const addAndBtn = addClauseRow.createEl('button', { text: '➕ И условие', cls: 'tn-btn tn-btn-ghost' });
          addAndBtn.addEventListener('click', () => {
            if (clauses.length > 0) branch.join = 'and';
            clauses.push({ operator: '<=', compare_to: { kind: 'literal', value: '' } });
            branch.clauses = clauses;
            redraw();
          });
          const addOrBtn = addClauseRow.createEl('button', { text: '➕ ИЛИ условие', cls: 'tn-btn tn-btn-ghost' });
          addOrBtn.addEventListener('click', () => {
            if (clauses.length > 0) branch.join = 'or';
            clauses.push({ operator: '<=', compare_to: { kind: 'literal', value: '' } });
            branch.clauses = clauses;
            redraw();
          });
        }

        const thenRow = branchBox.createDiv({ cls: 'tn-lims-flex' });
        thenRow.createSpan({ text: 'то показатель =' });
        // Свободный ввод (2026-08-23, по прямому запросу пользователя) — раньше
        // результат ветки был ЖЁСТКО ограничен выпадающим списком показателей
        // метода (determinableIndicators, напр. В1/В2/В3 у ГВ) — не давало
        // написать вывод вида "Соответствует"/"Не соответствует" для правил
        // сравнения с целевым показателем (target_group_compliance). Текстовое
        // поле — источник истины; select рядом — только подсказка/быстрая
        // вставка (показатели метода + стандартные варианты соответствия),
        // сбрасывается на placeholder после вставки.
        const gradeInput = thenRow.createEl('input', {
          attr: { type: 'text', placeholder: 'показатель или вывод (свободный ввод)' },
          cls: 'tn-lims-input',
        });
        gradeInput.value = branch.grade;
        gradeInput.addEventListener('change', () => { branch.grade = gradeInput.value.trim(); });
        const gradeSelect = thenRow.createEl('select', { cls: 'tn-lims-select', attr: { title: 'быстрая вставка' } });
        gradeSelect.createEl('option', { attr: { value: '' }, text: '— вставить —' });
        const quickPicks = [...determinableIndicators, ...COMPLIANCE_VERDICTS.filter(v => !determinableIndicators.includes(v))];
        for (const g of quickPicks) gradeSelect.createEl('option', { attr: { value: g }, text: g });
        gradeSelect.addEventListener('change', () => {
          if (!gradeSelect.value) return;
          branch.grade = gradeSelect.value;
          gradeInput.value = gradeSelect.value;
          gradeSelect.value = '';
        });
      });
    };
    redraw();
    const addRow = card.createDiv({ cls: 'tn-lims-flex' });
    const addIfBtn = addRow.createEl('button', { text: '➕ Ветка «Если…»', cls: 'tn-btn tn-btn-ghost' });
    addIfBtn.addEventListener('click', () => {
      rule.branches.push({
        clauses: [{ operator: '<=', compare_to: { kind: 'literal', value: '' } }],
        grade: determinableIndicators[0] || '',
      });
      redraw();
    });
    const addElseBtn = addRow.createEl('button', { text: '➕ Ветка «Иначе»', cls: 'tn-btn tn-btn-ghost' });
    addElseBtn.addEventListener('click', () => {
      rule.branches.push({ grade: determinableIndicators[0] || '' });
      redraw();
    });
  }

  /** Динамическая таблица «Оцениваемый атрибут» / «Куда записать результат
   * оценки» (2026-08-22v3, по прямой правке пользователя) — схема условий
   * правила (branches) применяется ОТДЕЛЬНО к каждой строке: значение
   * input_attribute_id подставляется как неявная левая часть во все условия,
   * результат совпавшей ветки пишется в output_attribute_id. Строк может быть
   * несколько — одно и то же правило можно применить сразу к нескольким
   * атрибутам. */
  private renderSubjectRows(card: HTMLElement, rule: ClassificationRule, attrs: MethodAttribute[]): void {
    card.createDiv({ cls: 'tn-lims-meta' }).setText('Оцениваемый атрибут → куда записать результат оценки:');
    const table = card.createEl('table', { cls: 'tn-table' });
    const thead = table.createEl('thead').createEl('tr');
    thead.createEl('th', { text: 'Оцениваемый атрибут' });
    thead.createEl('th', { text: 'Куда записать результат оценки' });
    thead.createEl('th');
    const tbody = table.createEl('tbody');
    let redraw: () => void;
    redraw = () => {
      tbody.empty();
      rule.subjects.forEach((subject, i) => {
        const tr = tbody.createEl('tr');
        const inputSelect = tr.createEl('td').createEl('select', { cls: 'tn-lims-select' });
        inputSelect.createEl('option', { attr: { value: '' }, text: '— атрибут —' });
        for (const a of attrs) {
          if (!a.id) continue;
          inputSelect.createEl('option', { attr: { value: a.id }, text: a.name || a.id });
        }
        inputSelect.value = subject.input_attribute_id;
        inputSelect.addEventListener('change', () => { subject.input_attribute_id = inputSelect.value; });

        const outputSelect = tr.createEl('td').createEl('select', { cls: 'tn-lims-select' });
        outputSelect.createEl('option', { attr: { value: '' }, text: '— атрибут —' });
        for (const a of attrs) {
          if (!a.id) continue;
          outputSelect.createEl('option', { attr: { value: a.id }, text: a.name || a.id });
        }
        outputSelect.value = subject.output_attribute_id;
        outputSelect.addEventListener('change', () => { subject.output_attribute_id = outputSelect.value; });

        const delBtn = tr.createEl('td').createEl('button', { text: '✖', cls: 'tn-btn tn-btn-ghost' });
        delBtn.addEventListener('click', () => { rule.subjects.splice(i, 1); redraw(); });
      });
    };
    redraw();
    const addBtn = card.createEl('button', { text: '➕ Строка', cls: 'tn-btn tn-btn-ghost' });
    addBtn.addEventListener('click', () => {
      rule.subjects.push({ input_attribute_id: '', output_attribute_id: '' });
      redraw();
    });
  }

  /** Редактор операнда правой части сравнения («сравнить с») — переключатель
   * вида (атрибут/значение/целевой показатель заявки) + соответствующий
   * под-контрол. Мутирует operand на месте. */
  private renderOperandEditor(container: HTMLElement, operand: Operand, attrs: MethodAttribute[]): void {
    const box = container.createDiv({ cls: 'tn-lims-flex' });
    const kindSelect = box.createEl('select', { cls: 'tn-lims-select' });
    const kindOptions: Array<[Operand['kind'], string]> = [
      ['literal', 'значению'], ['attribute', 'другому атрибуту'], ['target_indicator', 'целевому показателю заявки'],
    ];
    for (const [val, kLabel] of kindOptions) kindSelect.createEl('option', { attr: { value: val }, text: kLabel });
    kindSelect.value = operand.kind;

    const subEl = box.createDiv({ cls: 'tn-lims-flex' });
    const renderSub = () => {
      subEl.empty();
      if (operand.kind === 'attribute') {
        const sel = subEl.createEl('select', { cls: 'tn-lims-select' });
        sel.createEl('option', { attr: { value: '' }, text: '— атрибут —' });
        for (const a of attrs) {
          if (!a.id) continue;
          sel.createEl('option', { attr: { value: a.id }, text: a.name || a.id });
        }
        sel.value = operand.id;
        sel.addEventListener('change', () => { (operand as { kind: 'attribute'; id: string }).id = sel.value; });
      } else if (operand.kind === 'literal') {
        const input = subEl.createEl('input', { attr: { type: 'text', placeholder: 'значение (число, Да/Нет, показатель…)' }, cls: 'tn-lims-input' });
        input.value = String(operand.value);
        input.addEventListener('change', () => { (operand as { kind: 'literal'; value: string | number }).value = parseConditionLiteral(input.value); });
      } else {
        subEl.createSpan({ cls: 'tn-lims-meta', text: 'целевой показатель заявки' });
      }
    };
    renderSub();
    kindSelect.addEventListener('change', () => {
      const kind = kindSelect.value as Operand['kind'];
      if (kind === 'attribute') Object.assign(operand, { kind: 'attribute', id: attrs.find(a => a.id)?.id || '' });
      else if (kind === 'literal') Object.assign(operand, { kind: 'literal', value: '' });
      else Object.assign(operand, { kind: 'target_indicator' });
      // удалить более не относящиеся к делу поля прежнего вида операнда
      if (kind !== 'attribute') delete (operand as Record<string, unknown>).id;
      if (kind !== 'literal') delete (operand as Record<string, unknown>).value;
      renderSub();
    });
  }

  /** Валидация перед сохранением — сообщения на русском, показываются через Notice. */
  private validateAttributesAndRules(attrs: MethodAttribute[], rules: ClassificationRule[]): string | null {
    const ids = new Set<string>();
    for (const a of attrs) {
      if (!a.id.trim()) return 'У каждого атрибута должен быть заполнен id';
      // id атрибута — идентификатор в DSL-формулах (lab-service/dsl.go): только
      // латиница/цифры/подчёркивание, не с цифры — иначе формулы, ссылающиеся на
      // атрибут, не разберутся на сервере.
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(a.id)) {
        return `id атрибута «${a.id}» должен быть латиницей без пробелов (буквы/цифры/«_», не начинать с цифры)`;
      }
      if (ids.has(a.id)) return `Повторяющийся id атрибута: ${a.id}`;
      ids.add(a.id);
      if (!a.name.trim()) return `Атрибут «${a.id}»: укажите название`;
      if (a.fill_method === 'calculated' && !a.formula?.trim()) {
        return `Атрибут «${a.id}»: укажите формулу (способ заполнения — «Расчёт»)`;
      }
      if (a.fill_method === 'classification' && !rules.some(r => r.subjects.some(s => s.output_attribute_id === a.id))) {
        return `Атрибут «${a.id}»: способ заполнения «Правила классификации», но ни одно правило не пишет в этот атрибут — добавьте строку с результатом «${a.id}» в таблицу правила или смените способ заполнения`;
      }
      if (a.fill_method !== 'calculated' && a.fill_method !== 'classification' && a.level === 'aggregated' && !a.aggregation) {
        return `Атрибут «${a.id}»: укажите принцип агрегирования или формулу`;
      }
    }
    for (const r of rules) {
      if (r.branches.length === 0) return 'У каждого правила классификации добавьте хотя бы одну ветку («Если…» или «Иначе»)';
      if (r.subjects.length === 0) return 'У каждого правила классификации добавьте хотя бы одну строку «Оцениваемый атрибут → куда записать результат»';
      for (const branch of r.branches) {
        if (!branch.grade.trim()) return 'У каждой ветки правила классификации укажите показатель';
        for (const clause of branch.clauses || []) {
          // compare_to может быть не задан у повреждённых/устаревших данных
          // (см. renderOperandEditor) — к моменту сохранения renderBranchRows
          // уже самоисправил их в памяти, но не полагаемся на порядок вызовов.
          if (clause.compare_to?.kind === 'attribute' && !ids.has(clause.compare_to.id)) {
            return `Условие правила классификации ссылается на несуществующий атрибут «${clause.compare_to.id}»`;
          }
        }
      }
      for (const subject of r.subjects) {
        if (!subject.input_attribute_id || !ids.has(subject.input_attribute_id)) {
          return 'В таблице правила классификации укажите оцениваемый атрибут для каждой строки';
        }
        if (!subject.output_attribute_id || !ids.has(subject.output_attribute_id)) {
          return `Правило классификации: укажите, куда записать результат оценки атрибута «${subject.input_attribute_id}»`;
        }
      }
    }
    return null;
  }

  /** Объекты исследования — только чтение (создание в sbe-requests). Название
   * объекта — активная ссылка на список связанных с ним заявок (2026-10-18). */
  private async renderObjects(): Promise<void> {
    this.bodyEl.createDiv({ cls: 'tn-lims-meta', text: 'Загрузка…' });
    try {
      const objects = await this.plugin.syncService.listObjects();
      this.bodyEl.empty();
      if (objects.length === 0) {
        this.bodyEl.createDiv({ cls: 'tn-lims-meta tn-lims-p24' }).setText('Объектов пока нет.');
        return;
      }
      const table = this.bodyEl.createEl('table', { cls: 'tn-table tn-lims-objects-table' });
      const thead = table.createEl('thead').createEl('tr');
      for (const h of ['Название', 'Описание', 'Характеристики']) thead.createEl('th').setText(h);
      const tbody = table.createEl('tbody');
      for (const o of objects) {
        const label = o.name || `#${o.id}`;
        const tr = tbody.createEl('tr');
        const nameTd = tr.createEl('td', { cls: 'tn-lims-objects-name' });
        const link = nameTd.createEl('a', { cls: 'tn-lims-object-link', text: label });
        link.addEventListener('click', (ev) => {
          ev.preventDefault();
          void this.showRequestsForObject(o.id, label);
        });
        tr.createEl('td', { cls: 'tn-lims-objects-desc' }).setText(o.description || '—');
        tr.createEl('td', { cls: 'tn-lims-objects-char' }).setText(this.objectCharacteristicsText(o.characteristics));
      }
    } catch (e: unknown) {
      this.bodyEl.empty();
      this.bodyEl.createDiv({ cls: 'tn-lims-error' }).setText(`Ошибка: ${errorMessage(e)}`);
    }
  }

  /** Характеристики объекта — компактно, парами «ключ: значение» через «;»
   * (вместо сырого JSON, растягивавшего колонку). */
  private objectCharacteristicsText(characteristics: Record<string, unknown> | undefined): string {
    const entries = Object.entries(characteristics || {});
    if (entries.length === 0) return '—';
    return entries.map(([k, v]) => `${k}: ${this.fmt(v)}`).join('; ');
  }

  /** Испытатели — список (viewer) + создание/правка/удаление (editor+). */
  private async renderInventors(): Promise<void> {
    this.bodyEl.createDiv({ cls: 'tn-lims-meta', text: 'Загрузка…' });
    try {
      const inventors = await this.plugin.syncService.listInventors();
      this.bodyEl.empty();
      if (this.canEditRefs) {
        this.renderInventorForm();
      }
      if (inventors.length === 0) {
        this.bodyEl.createDiv({ cls: 'tn-lims-meta tn-lims-p24' }).setText('Испытателей пока нет.');
        return;
      }
      const table = this.bodyEl.createEl('table', { cls: 'tn-table' });
      const thead = table.createEl('thead').createEl('tr');
      for (const h of ['ФИО', 'E-mail', 'Телефон', 'Отдел', 'Должность', '']) thead.createEl('th').setText(h);
      const tbody = table.createEl('tbody');
      for (const inv of inventors) {
        this.renderInventorRow(tbody, inv);
      }
    } catch (e: unknown) {
      this.bodyEl.empty();
      this.bodyEl.createDiv({ cls: 'tn-lims-error' }).setText(`Ошибка: ${errorMessage(e)}`);
    }
  }

  private renderInventorRow(tbody: HTMLElement, inv: Inventor): void {
    const tr = tbody.createEl('tr');
    tr.createEl('td').setText(inv.name);
    tr.createEl('td').setText(inv.email || '—');
    tr.createEl('td').setText(inv.phone || '—');
    tr.createEl('td').setText(inv.department || '—');
    tr.createEl('td').setText(inv.position || '—');
    const actions = tr.createEl('td');
    if (!this.canEditRefs) return;
    const editBtn = actions.createEl('button', { text: '✎', cls: 'tn-btn tn-btn-ghost' });
    const delBtn = actions.createEl('button', { text: '✖', cls: 'tn-btn tn-btn-ghost' });
    editBtn.addEventListener('click', () => this.renderInventorEditRow(tbody, tr, inv));
    delBtn.addEventListener('click', async () => {
      if (!window.confirm(`Удалить испытателя «${inv.name}»?`)) return;
      try {
        await this.plugin.syncService.deleteInventor(inv.id);
        new Notice('Испытатель удалён');
        await this.renderInventors();
      } catch (e: unknown) {
        new Notice(`Ошибка: ${errorMessage(e)}`);
      }
    });
  }

  /** Заменяет строку таблицы на форму правки испытателя (по месту, без перехода). */
  private renderInventorEditRow(tbody: HTMLElement, tr: HTMLElement, inv: Inventor): void {
    tr.empty();
    const nameInp = tr.createEl('td').createEl('input', { attr: { type: 'text' }, cls: 'tn-lims-input' });
    nameInp.value = inv.name;
    const emailInp = tr.createEl('td').createEl('input', { attr: { type: 'text' }, cls: 'tn-lims-input' });
    emailInp.value = inv.email;
    const phoneInp = tr.createEl('td').createEl('input', { attr: { type: 'text' }, cls: 'tn-lims-input' });
    phoneInp.value = inv.phone;
    const deptInp = tr.createEl('td').createEl('input', { attr: { type: 'text' }, cls: 'tn-lims-input' });
    deptInp.value = inv.department;
    const posInp = tr.createEl('td').createEl('input', { attr: { type: 'text' }, cls: 'tn-lims-input' });
    posInp.value = inv.position;
    const actions = tr.createEl('td');
    const saveBtn = actions.createEl('button', { text: '💾', cls: 'tn-btn tn-btn-primary' });
    const cancelBtn = actions.createEl('button', { text: '✖', cls: 'tn-btn tn-btn-ghost' });
    saveBtn.addEventListener('click', async () => {
      if (!nameInp.value.trim() || !emailInp.value.trim()) { new Notice('Укажите ФИО и e-mail'); return; }
      try {
        await this.plugin.syncService.updateInventor(inv.id, {
          name: nameInp.value.trim(),
          email: emailInp.value.trim(),
          phone: phoneInp.value.trim(),
          department: deptInp.value.trim(),
          position: posInp.value.trim(),
        });
        new Notice('Испытатель обновлён');
        await this.renderInventors();
      } catch (e: unknown) {
        new Notice(`Ошибка: ${errorMessage(e)}`);
      }
    });
    cancelBtn.addEventListener('click', () => void this.renderInventors());
  }

  private renderInventorForm(): void {
    const form = this.bodyEl.createDiv({ cls: 'tn-lims-series-form' });
    const row = form.createDiv({ cls: 'tn-lims-flex' });
    const name = row.createEl('input', { attr: { type: 'text', placeholder: 'ФИО' }, cls: 'tn-lims-input' });
    const email = row.createEl('input', { attr: { type: 'text', placeholder: 'E-mail' }, cls: 'tn-lims-input' });
    const phone = row.createEl('input', { attr: { type: 'text', placeholder: 'Телефон' }, cls: 'tn-lims-input' });
    const department = row.createEl('input', { attr: { type: 'text', placeholder: 'Отдел' }, cls: 'tn-lims-input' });
    const position = row.createEl('input', { attr: { type: 'text', placeholder: 'Должность' }, cls: 'tn-lims-input' });
    const addBtn = row.createEl('button', { text: '➕ Добавить', cls: 'tn-btn tn-btn-primary' });
    addBtn.addEventListener('click', async () => {
      if (!name.value.trim() || !email.value.trim()) { new Notice('Укажите ФИО и e-mail'); return; }
      try {
        await this.plugin.syncService.createInventor({
          name: name.value.trim(), email: email.value.trim(),
          phone: phone.value.trim() || undefined,
          department: department.value.trim() || undefined,
          position: position.value.trim() || undefined,
        });
        new Notice('Испытатель добавлен');
        await this.renderInventors();
      } catch (e: unknown) {
        new Notice(`Ошибка: ${errorMessage(e)}`);
      }
    });
  }

  /** Оборудование — список (viewer) + создание/правка/удаление (editor+). */
  private async renderEquipment(): Promise<void> {
    this.bodyEl.createDiv({ cls: 'tn-lims-meta', text: 'Загрузка…' });
    try {
      const [equipment, links] = await Promise.all([
        this.plugin.syncService.listEquipment(),
        this.plugin.syncService.listAllEquipmentLinks(),
      ]);
      this.bodyEl.empty();
      if (this.canEditRefs) {
        this.renderEquipmentForm();
      }
      if (equipment.length === 0) {
        this.bodyEl.createDiv({ cls: 'tn-lims-meta tn-lims-p24' }).setText('Оборудования пока нет.');
        return;
      }
      // Оборудование, привязанное хотя бы к одному основному (equipment_links,
      // 2026-08-26), не показывается отдельной карточкой верхнего уровня — только
      // внутри карточки(-ек) своего основного прибора, всегда видимым вложенным
      // списком, как связанные документы в sbe-documents (см. renderEquipmentCard).
      const auxiliaryIds = new Set(links.map(l => l.auxiliary_equipment_id));
      for (const eq of equipment) {
        if (auxiliaryIds.has(eq.id)) continue;
        this.renderEquipmentCard(this.bodyEl, eq, equipment, links);
      }
    } catch (e: unknown) {
      this.bodyEl.empty();
      this.bodyEl.createDiv({ cls: 'tn-lims-error' }).setText(`Ошибка: ${errorMessage(e)}`);
    }
  }

  /** Свёрнутая карточка — код/название/дата последней калибровки (если калибровок ещё
   * не было — дата более свежей из поверок, сертификат/акт). Остальные поля, сканы,
   * документация, журнал калибровок, привязка к методам/оборудованию — только в
   * раскрытых деталях (2026-08-26, прямой запрос пользователя — не перегружать общий
   * список). initialOpen/openEquipmentIds — см. поле класса, сохраняет раскрытость
   * карточки через перестройку всего списка.
   *
   * Вспомогательное оборудование (2026-09-03, по образцу «Документов» —
   * renderCard/renderChildItem в sbe-documents/src/ui/documents-view.ts: связанные
   * документы там ВСЕГДА видны вложенным списком внутри карточки родителя в общем
   * перечне, не только при открытии карточки) — показывается здесь же, СРАЗУ, тем
   * же рендером карточки рекурсивно (своя картинка/сканы/калибровка нужны и у
   * вложенного прибора, поэтому не лёгкий read-only рядок, как в «Документах», а
   * полноценная — но по умолчанию свёрнутая — карточка). В отличие от документов
   * (там `parent_id` — связь один-к-одному, у вложенного нет своей карточки) у
   * оборудования связь many-to-many: один вспомогательный прибор, привязанный к
   * нескольким основным, закономерно отрисуется здесь по разу под КАЖДЫМ из них. */
  private renderEquipmentCard(
    container: HTMLElement, eq: Equipment, allEquipment: Equipment[], links: EquipmentLink[],
  ): void {
    const card = container.createDiv({ cls: 'tn-lims-method' });
    const verificationDates = [eq.verification_cert_date, eq.verification_act_date].filter(Boolean).sort();
    const latestVerification = verificationDates.length > 0 ? verificationDates[verificationDates.length - 1] : '';
    const dateLabel = eq.last_calibration
      ? `калибровка ${this.formatDate(eq.last_calibration)}`
      : latestVerification
        ? `поверка ${this.formatDate(latestVerification)}`
        : 'нет данных о калибровке/поверке';
    const typeLabel = eq.type === 'auxiliary' ? 'Вспомогательное · ' : '';
    const header = `${eq.code} — ${eq.name || 'без названия'} · ${typeLabel}${dateLabel}`;
    this.renderCollapsibleSection(card, header, (body) => {
      void this.renderEquipmentCardDetails(body, eq, allEquipment, links);
    }, {
      initialOpen: this.openEquipmentIds.has(eq.id),
      onToggle: (open) => { if (open) this.openEquipmentIds.add(eq.id); else this.openEquipmentIds.delete(eq.id); },
    });

    const auxiliaries = links.filter(l => l.main_equipment_id === eq.id);
    if (auxiliaries.length > 0) {
      const byId = new Map(allEquipment.map(e => [e.id, e]));
      const childrenWrap = card.createDiv({ cls: 'tn-lims-equipment-children' });
      for (const link of auxiliaries) {
        const auxEq = byId.get(link.auxiliary_equipment_id);
        if (auxEq) this.renderEquipmentCard(childrenWrap, auxEq, allEquipment, links);
      }
    }
  }

  private async renderEquipmentCardDetails(
    body: HTMLElement, eq: Equipment, allEquipment: Equipment[], links: EquipmentLink[],
  ): Promise<void> {
    body.createDiv({ cls: 'tn-lims-meta' }).setText('Загрузка…');
    try {
      const methodLinks = await this.plugin.syncService.listEquipmentMethods(eq.id);
      body.empty();

      this.renderEquipmentFieldsForm(body, eq);

      // QR-этикетка оборудования (2026-08-27) — постоянная, клеится один раз на
      // прибор сразу после создания записи (не только для «Основного» для
      // метода — этикетка нужна раньше, чем настроена привязка к методу, чтобы
      // физически промаркировать прибор). Кодирует код оборудования (тем же
      // текстом, что подпись под ним), не ссылку — см. renderMobileQr; сканирует
      // внешнее приложение телефона, код испытатель вставляет вручную в
      // sbe-lims-mobile. Кнопка ничего не создаёт на сервере — просто
      // показывает/печатает ту же самую этикетку.
      const qrRow = body.createDiv({ cls: 'tn-lims-qr-block tn-lims-mb12' });
      const qrCanvas = qrRow.createEl('canvas');
      void renderMobileQr(qrCanvas, eq.code || `#${eq.id}`);
      const qrInfo = qrRow.createDiv();
      qrInfo.createDiv({ cls: 'tn-lims-meta', text: 'QR-этикетка для мобильной калибровки' });
      const qrPrintBtn = qrInfo.createEl('button', { text: '🖶 Печать этикетки', cls: 'tn-btn tn-btn-ghost' });
      qrPrintBtn.addEventListener('click', () => void this.printEquipmentQrLabel(eq));

      this.renderEquipmentVerificationBlock(body, eq, 'verification_cert', 'Сертификат аттестации',
        eq.verification_cert_number, eq.verification_cert_date, eq.verification_cert_file_url);
      this.renderEquipmentVerificationBlock(body, eq, 'verification_act', 'Акт поверки',
        eq.verification_act_number, eq.verification_act_date, eq.verification_act_file_url);

      const docsDiv = body.createDiv({ cls: 'tn-lims-mb12' });
      void this.renderEquipmentDocuments(docsDiv, eq);

      // Привязка к методам — только у «Основного» оборудования (2026-09-03: роль
      // теперь единая на всё оборудование, eq.type, а не per-method выбор — у
      // вспомогательного оборудования смысла привязываться к методу напрямую нет,
      // только к основному/другому вспомогательному прибору, см. renderEquipmentRelated).
      if (eq.type === 'main') {
        const methodsDiv = body.createDiv({ cls: 'tn-lims-mb12' });
        this.renderEquipmentMethodLinks(methodsDiv, eq, methodLinks);
      }

      const relatedDiv = body.createDiv({ cls: 'tn-lims-mb12' });
      this.renderEquipmentRelated(relatedDiv, eq, allEquipment, links);

      // Поля калибровки — только для «Основного» оборудования (2026-09-03: раньше
      // проверялось по роли связи с методом, теперь — по eq.type напрямую).
      if (eq.type === 'main') {
        const calibDiv = body.createDiv({ cls: 'tn-lims-mb12' });
        void this.renderEquipmentCalibrationBlock(calibDiv, eq, methodLinks);
      }

      if (this.canEditRefs) {
        const delBtn = body.createEl('button', { text: '✖ Удалить оборудование', cls: 'tn-btn tn-btn-ghost' });
        delBtn.addEventListener('click', async () => {
          if (!window.confirm(`Удалить оборудование «${eq.name}»?`)) return;
          try {
            await this.plugin.syncService.deleteEquipment(eq.id);
            this.openEquipmentIds.delete(eq.id);
            new Notice('Оборудование удалено');
            await this.renderEquipment();
          } catch (e: unknown) {
            new Notice(`Ошибка: ${errorMessage(e)}`);
          }
        });
      }
    } catch (e: unknown) {
      body.empty();
      body.createDiv({ cls: 'tn-lims-error' }).setText(`Ошибка: ${errorMessage(e)}`);
    }
  }

  private renderEquipmentFieldsForm(body: HTMLElement, eq: Equipment): void {
    if (!this.canEditRefs) {
      body.createDiv({ cls: 'tn-lims-meta tn-lims-mb8' }).setText(
        `Код (инвентарный): ${eq.code || '—'} · Заводской №: ${eq.serial_number || '—'}` +
        (eq.measurement_range ? ` · Диапазон: ${eq.measurement_range}` : '') +
        (eq.accuracy ? ` · Погрешность: ${eq.accuracy}` : '') +
        ` · Расположение: ${eq.location || '—'} · Ответственный: ${eq.responsible || '—'} · Статус: ${eq.status || '—'}` +
        (eq.commissioned_at ? ` · Ввод в эксплуатацию: ${this.formatDate(eq.commissioned_at)}` : '') +
        (eq.service_life ? ` · Нормативный срок эксплуатации: ${eq.service_life}` : ''),
      );
      return;
    }
    const form = body.createDiv({ cls: 'tn-lims-series-form' });
    const row1 = form.createDiv({ cls: 'tn-lims-flex' });
    const codeInp = row1.createEl('input', { attr: { type: 'text', placeholder: 'Код' }, cls: 'tn-lims-input' });
    codeInp.value = eq.code;
    const nameInp = row1.createEl('input', { attr: { type: 'text', placeholder: 'Название' }, cls: 'tn-lims-input' });
    nameInp.value = eq.name;
    const statusInp = row1.createEl('input', { attr: { type: 'text', placeholder: 'Статус' }, cls: 'tn-lims-input' });
    statusInp.value = eq.status;
    const row2 = form.createDiv({ cls: 'tn-lims-flex' });
    const locInp = row2.createEl('input', { attr: { type: 'text', placeholder: 'Расположение' }, cls: 'tn-lims-input' });
    locInp.value = eq.location;
    const respInp = row2.createEl('input', { attr: { type: 'text', placeholder: 'Ответственный' }, cls: 'tn-lims-input' });
    respInp.value = eq.responsible;
    // Реквизиты для таблиц протокола (2026-12-10): заводской номер, диапазон,
    // погрешность/класс/цена деления — см. спеку equipment-si-protocol-tables.
    const row2b = form.createDiv({ cls: 'tn-lims-flex' });
    const serialInp = row2b.createEl('input', {
      attr: { type: 'text', placeholder: 'Заводской номер' }, cls: 'tn-lims-input',
    });
    serialInp.value = eq.serial_number || '';
    const rangeInp = row2b.createEl('input', {
      attr: { type: 'text', placeholder: 'Диапазон измерений (для СИ)' }, cls: 'tn-lims-input',
    });
    rangeInp.value = eq.measurement_range || '';
    const accuracyInp = row2b.createEl('input', {
      attr: { type: 'text', placeholder: 'Погрешность / класс точности / цена деления' }, cls: 'tn-lims-input',
    });
    accuracyInp.value = eq.accuracy || '';
    const row3 = form.createDiv({ cls: 'tn-lims-flex' });
    row3.createSpan({ text: 'Дата ввода в эксплуатацию:', cls: 'tn-lims-meta' });
    const commInp = row3.createEl('input', { attr: { type: 'date' }, cls: 'tn-lims-input' });
    commInp.value = eq.commissioned_at;
    const lifeInp = row3.createEl('input', {
      attr: { type: 'text', placeholder: 'Нормативный срок эксплуатации, напр. 10 лет' }, cls: 'tn-lims-input',
    });
    lifeInp.value = eq.service_life;
    // Лаборатория (2026-09-04) — явная привязка (Equipment.lab_id), НЕ выводится из
    // привязанных методов; основа для per-lab оповещений о сроке поверки.
    row3.createSpan({ text: 'Лаборатория:', cls: 'tn-lims-meta' });
    const labSelect = row3.createEl('select', { cls: 'tn-lims-select' });
    labSelect.createEl('option', { value: '0', text: '— Не привязано —' });
    for (const lab of this.labs) labSelect.createEl('option', { value: String(lab.id), text: lab.name || lab.code });
    labSelect.value = eq.lab_id ? String(eq.lab_id) : '0';
    // Основное/Вспомогательное (2026-09-03) — единая роль на всё оборудование
    // (заменяет прежний per-method выбор, см. AGENTS.md). От неё зависит, виден ли
    // ниже раздел «Привязанные методы» и блок калибровки (renderEquipmentCardDetails).
    const typeRow = form.createDiv({ cls: 'tn-lims-flex' });
    const typeCheckbox = typeRow.createEl('input', { attr: { type: 'checkbox' } });
    typeCheckbox.checked = eq.type !== 'auxiliary';
    typeRow.createSpan({ text: 'Основное оборудование (снять — вспомогательное)' });
    const saveBtn = form.createEl('button', { text: '💾 Сохранить', cls: 'tn-btn tn-btn-primary' });
    saveBtn.addEventListener('click', async () => {
      if (!codeInp.value.trim() || !nameInp.value.trim()) { new Notice('Укажите код и название'); return; }
      try {
        const newType: 'main' | 'auxiliary' = typeCheckbox.checked ? 'main' : 'auxiliary';
        const typeChanged = newType !== eq.type;
        const newLabId = Number(labSelect.value);
        await this.plugin.syncService.updateEquipment(eq.id, {
          code: codeInp.value.trim(),
          name: nameInp.value.trim(),
          serial_number: serialInp.value.trim(),
          measurement_range: rangeInp.value.trim(),
          accuracy: accuracyInp.value.trim(),
          location: locInp.value.trim(),
          responsible: respInp.value.trim(),
          status: statusInp.value.trim(),
          commissioned_at: commInp.value,
          service_life: lifeInp.value.trim(),
          type: newType,
          lab_id: newLabId,
        });
        new Notice('Оборудование обновлено');
        if (typeChanged) {
          // Меняется состав видимых секций карточки (методы/калибровка) — точечно
          // не обновить, нужен полный ре-рендер; карточка остаётся раскрытой сама
          // (openEquipmentIds), см. renderEquipmentCard.
          this.openEquipmentIds.add(eq.id);
          await this.renderEquipment();
        } else {
          eq.code = codeInp.value.trim();
          eq.name = nameInp.value.trim();
          eq.serial_number = serialInp.value.trim();
          eq.measurement_range = rangeInp.value.trim();
          eq.accuracy = accuracyInp.value.trim();
          eq.location = locInp.value.trim();
          eq.responsible = respInp.value.trim();
          eq.status = statusInp.value.trim();
          eq.commissioned_at = commInp.value;
          eq.service_life = lifeInp.value.trim();
          eq.lab_id = newLabId > 0 ? newLabId : null;
        }
      } catch (e: unknown) {
        new Notice(`Ошибка: ${errorMessage(e)}`);
      }
    });
  }

  /** Сертификат/акт поверки — номер+дата (обычный PATCH) + скан (отдельный multipart-
   * эндпоинт). kind различает, какую пару колонок обновлять на сервере. Сохранение и
   * загрузка скана НЕ вызывают renderEquipment() (2026-09-03, п.2/п.3 жалобы
   * пользователя) — карточка не схлопывается, а несохранённые соседние поля (номер/
   * дата второго блока и т.п.) не стираются: ссылка на текущий скан обновляется
   * точечно, в самом этом блоке. «Действует до» — только у акта поверки (акт поверки,
   * не сертификат аттестации, имеет срок действия — новое поле, п.1 жалобы). */
  private renderEquipmentVerificationBlock(
    body: HTMLElement, eq: Equipment, kind: 'verification_cert' | 'verification_act', label: string,
    number: string, date: string, fileUrl: string,
  ): void {
    const wrap = body.createDiv({ cls: 'tn-lims-mb8' });
    wrap.createEl('strong', { text: label + ': ' });
    if (!this.canEditRefs) {
      wrap.createSpan({ text: `№ ${number || '—'} от ${date ? this.formatDate(date) : '—'}` });
      if (kind === 'verification_act') {
        wrap.createSpan({ text: eq.verification_expiry_date ? ` · действует до ${this.formatDate(eq.verification_expiry_date)}` : '' });
      }
      if (fileUrl) wrap.createEl('a', { text: ' 📎 скан', attr: { href: fileUrl, target: '_blank' } });
      return;
    }
    const row = wrap.createDiv({ cls: 'tn-lims-flex' });
    const numInp = row.createEl('input', { attr: { type: 'text', placeholder: 'Номер' }, cls: 'tn-lims-input' });
    numInp.value = number;
    const dateInp = row.createEl('input', { attr: { type: 'date' }, cls: 'tn-lims-input' });
    dateInp.value = date;
    let expiryInp: HTMLInputElement | null = null;
    if (kind === 'verification_act') {
      row.createSpan({ text: 'Действует до:', cls: 'tn-lims-meta' });
      expiryInp = row.createEl('input', { attr: { type: 'date' }, cls: 'tn-lims-input' });
      expiryInp.value = eq.verification_expiry_date;
    }
    const saveBtn = row.createEl('button', { text: '💾', cls: 'tn-btn tn-btn-ghost' });
    saveBtn.addEventListener('click', async () => {
      try {
        if (kind === 'verification_cert') {
          await this.plugin.syncService.updateEquipment(eq.id, {
            verification_cert_number: numInp.value.trim(), verification_cert_date: dateInp.value,
          });
          eq.verification_cert_number = numInp.value.trim();
          eq.verification_cert_date = dateInp.value;
        } else {
          await this.plugin.syncService.updateEquipment(eq.id, {
            verification_act_number: numInp.value.trim(), verification_act_date: dateInp.value,
            verification_expiry_date: expiryInp?.value || '',
          });
          eq.verification_act_number = numInp.value.trim();
          eq.verification_act_date = dateInp.value;
          eq.verification_expiry_date = expiryInp?.value || '';
        }
        new Notice('Сохранено');
      } catch (e: unknown) {
        new Notice(`Ошибка: ${errorMessage(e)}`);
      }
    });
    const fileInp = row.createEl('input', { attr: { type: 'file' } });
    const uploadBtn = row.createEl('button', { text: '📎 Загрузить скан', cls: 'tn-btn tn-btn-ghost' });
    const scanLinkWrap = row.createSpan();
    const renderScanLink = (url: string): void => {
      scanLinkWrap.empty();
      if (url) scanLinkWrap.createEl('a', { text: '📎 текущий скан', attr: { href: url, target: '_blank' } });
    };
    renderScanLink(fileUrl);
    uploadBtn.addEventListener('click', async () => {
      const file = fileInp.files?.[0];
      if (!file) { new Notice('Выберите файл'); return; }
      try {
        const data = await file.arrayBuffer();
        await this.plugin.syncService.uploadEquipmentScan(eq.id, kind, data, file.name);
        new Notice('Скан загружен');
        // Точечное обновление вместо renderEquipment(): свежий URL узнаём из полного
        // списка (точечного GET одного оборудования на клиенте нет), но правим только
        // ссылку в ЭТОМ блоке — соседние несохранённые поля не трогаем.
        const fresh = (await this.plugin.syncService.listEquipment()).find(e => e.id === eq.id);
        if (fresh) {
          const url = kind === 'verification_cert' ? fresh.verification_cert_file_url : fresh.verification_act_file_url;
          if (kind === 'verification_cert') eq.verification_cert_file_url = url; else eq.verification_act_file_url = url;
          renderScanLink(url);
        }
      } catch (e: unknown) {
        new Notice(`Ошибка: ${errorMessage(e)}`);
      }
    });
  }

  private async renderEquipmentDocuments(container: HTMLElement, eq: Equipment): Promise<void> {
    container.createDiv({ cls: 'tn-lims-meta' }).setText('Документация: загрузка…');
    try {
      const docs = await this.plugin.syncService.listEquipmentDocuments(eq.id);
      container.empty();
      container.createEl('strong', { text: 'Документация на оборудование' });
      if (docs.length === 0) container.createDiv({ cls: 'tn-lims-meta' }).setText('Файлов нет.');
      for (const d of docs) {
        const row = container.createDiv({ cls: 'tn-lims-flex' });
        row.createEl('a', { text: d.file_name, attr: { href: d.file_url, target: '_blank' } });
        if (this.canEditRefs) {
          const delBtn = row.createEl('button', { text: '✖', cls: 'tn-btn tn-btn-ghost' });
          delBtn.addEventListener('click', async () => {
            try {
              await this.plugin.syncService.deleteEquipmentDocument(eq.id, d.id);
              new Notice('Файл удалён');
              await this.renderEquipmentDocuments(container, eq);
            } catch (e: unknown) {
              new Notice(`Ошибка: ${errorMessage(e)}`);
            }
          });
        }
      }
      if (this.canEditRefs) {
        const row = container.createDiv({ cls: 'tn-lims-flex' });
        const fileInp = row.createEl('input', { attr: { type: 'file' } });
        const uploadBtn = row.createEl('button', { text: '➕ Загрузить документ', cls: 'tn-btn tn-btn-ghost' });
        uploadBtn.addEventListener('click', async () => {
          const file = fileInp.files?.[0];
          if (!file) { new Notice('Выберите файл'); return; }
          try {
            const data = await file.arrayBuffer();
            await this.plugin.syncService.uploadEquipmentDocument(eq.id, data, file.name);
            new Notice('Файл загружен');
            await this.renderEquipmentDocuments(container, eq);
          } catch (e: unknown) {
            new Notice(`Ошибка: ${errorMessage(e)}`);
          }
        });
      }
    } catch (e: unknown) {
      container.empty();
      container.createDiv({ cls: 'tn-lims-error' }).setText(`Ошибка: ${errorMessage(e)}`);
    }
  }

  /** Привязка к методам — только у «Основного» оборудования (вызывается из
   * renderEquipmentCardDetails только когда eq.type === 'main'). Роль связи
   * ('main') сервер выставляет сам из eq.type (2026-09-03) — здесь только
   * привязать/отвязать метод, без выбора роли (та раньше жила в per-link select). */
  private renderEquipmentMethodLinks(container: HTMLElement, eq: Equipment, links: EquipmentMethodLink[]): void {
    container.createEl('strong', { text: 'Привязанные методы' });
    if (links.length === 0) container.createDiv({ cls: 'tn-lims-meta' }).setText('Не привязано ни к одному методу.');
    for (const link of links) {
      const row = container.createDiv({ cls: 'tn-lims-flex' });
      row.createSpan({ text: this.methodName(link.method_id) });
      if (!this.canEditRefs) continue;
      const delBtn = row.createEl('button', { text: '✖', cls: 'tn-btn tn-btn-ghost' });
      delBtn.addEventListener('click', async () => {
        try {
          await this.plugin.syncService.deleteEquipmentMethod(eq.id, link.method_id);
          new Notice('Связь удалена');
          const fresh = await this.plugin.syncService.listEquipmentMethods(eq.id);
          container.empty();
          this.renderEquipmentMethodLinks(container, eq, fresh);
        } catch (e: unknown) {
          new Notice(`Ошибка: ${errorMessage(e)}`);
        }
      });
    }
    if (this.canEditRefs) {
      const linkedIds = new Set(links.map(l => l.method_id));
      const available = this.plugin.methods.filter(m => !linkedIds.has(m.id));
      if (available.length > 0) {
        const addRow = container.createDiv({ cls: 'tn-lims-flex' });
        const methodSelect = addRow.createEl('select', { cls: 'tn-lims-input' });
        for (const m of available) {
          methodSelect.createEl('option', { value: String(m.id), text: `${m.code} — ${m.name || 'без названия'}` });
        }
        const addBtn = addRow.createEl('button', { text: '➕ Привязать метод', cls: 'tn-btn tn-btn-ghost' });
        addBtn.addEventListener('click', async () => {
          const methodId = Number(methodSelect.value);
          if (!methodId) return;
          try {
            await this.plugin.syncService.setEquipmentMethod(eq.id, methodId);
            new Notice('Метод привязан');
            const fresh = await this.plugin.syncService.listEquipmentMethods(eq.id);
            container.empty();
            this.renderEquipmentMethodLinks(container, eq, fresh);
          } catch (e: unknown) {
            new Notice(`Ошибка: ${errorMessage(e)}`);
          }
        });
      }
    }
  }

  /** Привязка оборудование↔оборудование (2026-08-26, независимо от
   * EquipmentMethodLink — тот определяет видимость блока калибровки для метода,
   * этот — только группировку/отображение в общем списке): вспомогательные
   * приборы, прикреплённые к этому как к основному, и основные приборы, к которым
   * прикреплён этот (если он сам чей-то вспомогательный — many-to-many, можно
   * быть привязанным к нескольким основным). Цепочки любой глубины разрешены
   * (2026-09-03), бэкенд (handleAddEquipmentAuxiliary) отклоняет привязку, которая
   * замкнула бы цикл. Здесь только управление связью (привязать/отвязать) —
   * сами карточки вспомогательного оборудования сюда НЕ дублируются: они уже
   * показаны всегда видимыми прямо в общем перечне под карточкой этого прибора,
   * см. renderEquipmentCard (2026-09-03, по образцу «Документов» — не показывать
   * одну и ту же карточку дважды). */
  private renderEquipmentRelated(
    container: HTMLElement, eq: Equipment, allEquipment: Equipment[], links: EquipmentLink[],
  ): void {
    const byId = new Map(allEquipment.map(e => [e.id, e]));
    container.createEl('strong', { text: 'Связанное оборудование' });

    const auxiliaries = links.filter(l => l.main_equipment_id === eq.id);
    container.createDiv({ cls: 'tn-lims-meta' }).setText('Вспомогательное оборудование:');
    if (auxiliaries.length === 0) container.createDiv({ cls: 'tn-lims-meta' }).setText('Не привязано.');
    for (const link of auxiliaries) {
      const auxEq = byId.get(link.auxiliary_equipment_id);
      const row = container.createDiv({ cls: 'tn-lims-flex' });
      row.createSpan({ text: auxEq ? `${auxEq.code} — ${auxEq.name || 'без названия'}` : `#${link.auxiliary_equipment_id}` });
      if (this.canEditRefs) {
        const detachBtn = row.createEl('button', { text: '✖ Отвязать', cls: 'tn-btn tn-btn-ghost' });
        detachBtn.addEventListener('click', async () => {
          try {
            await this.plugin.syncService.removeEquipmentAuxiliary(eq.id, link.auxiliary_equipment_id);
            new Notice('Связь удалена');
            this.openEquipmentIds.add(link.auxiliary_equipment_id);
            await this.renderEquipment();
          } catch (e: unknown) {
            new Notice(`Ошибка: ${errorMessage(e)}`);
          }
        });
      }
    }
    if (this.canEditRefs) {
      const linkedAuxIds = new Set(auxiliaries.map(l => l.auxiliary_equipment_id));
      const candidates = allEquipment.filter(e => e.id !== eq.id && !linkedAuxIds.has(e.id));
      if (candidates.length > 0) {
        const addRow = container.createDiv({ cls: 'tn-lims-flex' });
        const select = addRow.createEl('select', { cls: 'tn-lims-input' });
        for (const c of candidates) select.createEl('option', { value: String(c.id), text: `${c.code} — ${c.name || 'без названия'}` });
        const addBtn = addRow.createEl('button', { text: '➕ Прикрепить вспомогательный прибор', cls: 'tn-btn tn-btn-ghost' });
        addBtn.addEventListener('click', async () => {
          const auxId = Number(select.value);
          if (!auxId) return;
          try {
            await this.plugin.syncService.addEquipmentAuxiliary(eq.id, auxId);
            new Notice('Прибор привязан');
            this.openEquipmentIds.add(auxId);
            await this.renderEquipment();
          } catch (e: unknown) {
            new Notice(`Ошибка: ${errorMessage(e)}`);
          }
        });
      }
    }

    const mains = links.filter(l => l.auxiliary_equipment_id === eq.id);
    container.createDiv({ cls: 'tn-lims-meta' }).setText('Прикреплено к основным приборам:');
    if (mains.length === 0) container.createDiv({ cls: 'tn-lims-meta' }).setText('Ни к одному не прикреплено.');
    for (const link of mains) {
      const mainEq = byId.get(link.main_equipment_id);
      const row = container.createDiv({ cls: 'tn-lims-flex' });
      row.createSpan({ text: mainEq ? `${mainEq.code} — ${mainEq.name || 'без названия'}` : `#${link.main_equipment_id}` });
      if (this.canEditRefs) {
        const detachBtn = row.createEl('button', { text: '✖', cls: 'tn-btn tn-btn-ghost' });
        detachBtn.addEventListener('click', async () => {
          try {
            await this.plugin.syncService.removeEquipmentAuxiliary(link.main_equipment_id, eq.id);
            new Notice('Связь удалена');
            this.openEquipmentIds.add(eq.id);
            await this.renderEquipment();
          } catch (e: unknown) {
            new Notice(`Ошибка: ${errorMessage(e)}`);
          }
        });
      }
    }
    if (this.canEditRefs) {
      const linkedMainIds = new Set(mains.map(l => l.main_equipment_id));
      const candidates = allEquipment.filter(e => e.id !== eq.id && !linkedMainIds.has(e.id));
      if (candidates.length > 0) {
        const addRow = container.createDiv({ cls: 'tn-lims-flex' });
        const select = addRow.createEl('select', { cls: 'tn-lims-input' });
        for (const c of candidates) select.createEl('option', { value: String(c.id), text: `${c.code} — ${c.name || 'без названия'}` });
        const addBtn = addRow.createEl('button', { text: '➕ Прикрепить к основному прибору', cls: 'tn-btn tn-btn-ghost' });
        addBtn.addEventListener('click', async () => {
          const mainId = Number(select.value);
          if (!mainId) return;
          try {
            await this.plugin.syncService.addEquipmentAuxiliary(mainId, eq.id);
            new Notice('Прибор привязан');
            this.openEquipmentIds.add(eq.id);
            await this.renderEquipment();
          } catch (e: unknown) {
            new Notice(`Ошибка: ${errorMessage(e)}`);
          }
        });
      }
    }
  }

  /** Только для карточек «Основное» хотя бы для одного метода: межкалибровочный
   * период (своё значение на каждой единице оборудования), плановая дата следующей
   * калибровки (только чтение — считает сервер), журнал калибровок. */
  private async renderEquipmentCalibrationBlock(
    container: HTMLElement, eq: Equipment, methodLinks: EquipmentMethodLink[],
  ): Promise<void> {
    container.createDiv({ cls: 'tn-lims-meta' }).setText('Калибровка: загрузка…');
    try {
      const calibrations = await this.plugin.syncService.listEquipmentCalibrations(eq.id);
      container.empty();
      container.createEl('strong', { text: 'Калибровка (основное оборудование)' });

      // Раньше role по каждой связи, теперь блок и так рендерится только при
      // eq.type === 'main' (renderEquipmentCardDetails) — все привязанные методы
      // это "основные" для этого оборудования.
      const mainMethodIds = methodLinks.map(l => l.method_id);
      const intervalRow = container.createDiv({ cls: 'tn-lims-flex' });
      intervalRow.createSpan({ text: 'Межкалибровочный период, мес.:', cls: 'tn-lims-meta' });
      if (this.canEditRefs) {
        const intervalInp = intervalRow.createEl('input', { attr: { type: 'number', min: '1' }, cls: 'tn-lims-input' });
        if (eq.calibration_interval_months) intervalInp.value = String(eq.calibration_interval_months);
        const saveBtn = intervalRow.createEl('button', { text: '💾', cls: 'tn-btn tn-btn-ghost' });
        saveBtn.addEventListener('click', async () => {
          const n = Number(intervalInp.value);
          if (!n || n <= 0) { new Notice('Укажите период в месяцах'); return; }
          try {
            await this.plugin.syncService.updateEquipment(eq.id, { calibration_interval_months: n });
            new Notice('Сохранено');
            // Точечно обновляем только этот блок (next_calibration пересчитал
            // сервер) — не весь список, см. AGENTS.md/план правок оборудования.
            const fresh = (await this.plugin.syncService.listEquipment()).find(e => e.id === eq.id);
            if (fresh) { eq.calibration_interval_months = fresh.calibration_interval_months; eq.next_calibration = fresh.next_calibration; }
            container.empty();
            void this.renderEquipmentCalibrationBlock(container, eq, methodLinks);
          } catch (e: unknown) {
            new Notice(`Ошибка: ${errorMessage(e)}`);
          }
        });
      } else {
        intervalRow.createSpan({ text: eq.calibration_interval_months ? String(eq.calibration_interval_months) : '—' });
      }
      container.createDiv({ cls: 'tn-lims-meta' }).setText(
        `Плановая дата следующей калибровки: ${eq.next_calibration ? this.formatDate(eq.next_calibration) : '—'}`,
      );
      container.createEl('strong', { text: 'Журнал калибровок' });
      if (calibrations.length === 0) container.createDiv({ cls: 'tn-lims-meta' }).setText('Записей ещё нет.');
      else {
        const table = container.createEl('table', { cls: 'tn-table' });
        const thead = table.createEl('thead').createEl('tr');
        for (const h of ['Дата', 'Метод', 'Параметры', 'Результат', 'Файл', 'Кто внёс']) thead.createEl('th').setText(h);
        const tbody = table.createEl('tbody');
        for (const c of calibrations) {
          const tr = tbody.createEl('tr');
          tr.createEl('td').setText(this.formatDate(c.calibrated_at));
          tr.createEl('td').setText(c.method_id ? this.methodName(c.method_id) : '—');
          const cfg = c.method_id ? this.methodConfigOf(c.method_id) : null;
          // Ячейка "Параметры" — не единая строка через setText: data_type="curve"
          // (2026-08-28, WP1) хранит МАССИВ точек {x,y}, не скаляр — String(array)
          // давал "[object Object],[object Object],..." (живая жалоба пользователя).
          // Для такого атрибута — короткая сводка + кнопка «📈» с реальным графиком
          // (переиспользует уже готовый серверный PNG-эндпоинт), не попытка впихнуть
          // массив точек в текст.
          const paramsTd = tr.createEl('td');
          const scalarParts: string[] = [];
          if (c.amb_temp) scalarParts.push(`t=${c.amb_temp}`);
          if (c.amb_pres) scalarParts.push(`P=${c.amb_pres}`);
          if (c.amb_moist) scalarParts.push(`φ=${c.amb_moist}`);
          if (scalarParts.length > 0) paramsTd.createSpan({ text: scalarParts.join(', ') + ' ' });
          for (const [k, v] of Object.entries(c.values || {})) {
            const attr = cfg?.calibration_attributes.find(a => a.id === k);
            const attrName = attr?.name || k;
            if (attr?.data_type === 'curve' && Array.isArray(v)) {
              paramsTd.createSpan({ text: `${attrName}: ${v.length} точек ` });
              const chartBtn = paramsTd.createEl('button', { text: '📈', cls: 'tn-btn tn-btn-ghost' });
              chartBtn.setAttribute('title', 'Показать график');
              chartBtn.addEventListener('click', () => {
                void this.showCalibrationCurveChart(eq.id, c.id, k, attrName);
              });
              paramsTd.createSpan({ text: ' ' });
            } else {
              paramsTd.createSpan({ text: `${attrName}=${String(v)} ` });
            }
          }
          if (paramsTd.childNodes.length === 0) paramsTd.setText('—');
          tr.createEl('td').setText(c.result || '—');
          const fileTd = tr.createEl('td');
          if (c.file_url) fileTd.createEl('a', { text: '📎', attr: { href: c.file_url, target: '_blank' } });
          tr.createEl('td').setText(c.created_by || '—');
        }
      }
      if (this.canEditRefs) {
        this.renderEquipmentCalibrationForm(container, eq, mainMethodIds);
      }
    } catch (e: unknown) {
      container.empty();
      container.createDiv({ cls: 'tn-lims-error' }).setText(`Ошибка: ${errorMessage(e)}`);
    }
  }

  /** Печать постоянной QR-этикетки оборудования (2026-08-27). Отдельный HTML-файл,
   * открытый системным браузером (shell.openPath) — как и printQrSheet в
   * sbe-requests, НЕ window.print() поверх DOM самого Obsidian: первая версия
   * (скрытый узел + @media print прямо в окне Obsidian) на практике печатала
   * пустой документ. */
  private async printEquipmentQrLabel(eq: Equipment): Promise<void> {
    const code = eq.code || `#${eq.id}`;
    const dataUrl = await mobileQrDataUrl(code);
    const number = escapeHtml(code);
    const title = escapeHtml(eq.name || '');
    const html = `<!DOCTYPE html>
<html lang="ru"><head><meta charset="utf-8"><title>QR-этикетка оборудования</title>
<style>
  body { font-family: sans-serif; margin: 12px; }
  .label { display: flex; flex-direction: column; align-items: center; text-align: center;
    border: 1px dashed #999; border-radius: 8px; padding: 8px; width: 200px; }
  .label img { width: 160px; height: 160px; }
  .number { font-weight: 600; margin-top: 4px; }
  .title { font-size: 11px; color: #444; }
</style></head>
<body>
<div class="label"><img src="${dataUrl}" alt="QR"><div class="number">${number}</div><div class="title">${title}</div></div>
<script>window.onload = () => window.print();</script>
</body></html>`;
    await this.openPrintableHtml(html, `equipment-${eq.id}`);
  }

  /** Пишет HTML в yourbase/ и открывает системным браузером (shell.openPath) —
   * НЕ через Obsidian-встроенный просмотрщик (тот сидит в том же окне/DOM, что
   * и сам Obsidian, с тем же риском перехвата печати). */
  private async openPrintableHtml(html: string, baseName: string): Promise<void> {
    try {
      const dir = 'yourbase/sbe_lims/print';
      const adapter = this.app.vault.adapter;
      if (!(await adapter.exists(dir))) await adapter.mkdir(dir);
      const path = `${dir}/${baseName}-${Date.now()}.html`;
      await adapter.write(path, html);
      if (!(adapter instanceof FileSystemAdapter)) {
        new Notice(`Файл сохранён: ${path}`);
        return;
      }
      const fullPath = adapter.getFullPath(path);
      const { shell } = require('electron');
      const err = await shell.openPath(fullPath);
      if (err) new Notice(`Не удалось открыть системным приложением: ${err}`);
    } catch (e: unknown) {
      new Notice(`Ошибка подготовки печати: ${errorMessage(e)}`);
    }
  }

  /** Виджет таблицы точек калибровочной кривой (2026-08-28, WP1) — для
   * calibration_attributes.data_type="curve": набор пар x→y (напр. расстояние→тепловой
   * поток метода РП), вместо одного числа. Стартует с двух пустых строк (минимум для
   * линейной интерполяции), «➕ Точка» добавляет ещё. getPoints() фильтрует пустые/
   * нечисловые строки — испытателю не нужно чистить недописанные точки перед отправкой. */
  private renderCurvePointsField(container: HTMLElement): { getPoints: () => Array<{ x: number; y: number }> } {
    const wrap = container.createDiv({ cls: 'tn-lims-curve-points' });
    const rowsEl = wrap.createDiv();
    const rows: Array<{ x: HTMLInputElement; y: HTMLInputElement }> = [];
    const addRow = (): void => {
      const row = rowsEl.createDiv({ cls: 'tn-lims-flex' });
      const x = row.createEl('input', { attr: { type: 'number', placeholder: 'x' }, cls: 'tn-lims-input' });
      const y = row.createEl('input', { attr: { type: 'number', placeholder: 'y' }, cls: 'tn-lims-input' });
      const rm = row.createEl('button', { text: '✕', cls: 'tn-btn tn-btn-ghost' });
      rm.addEventListener('click', () => {
        row.remove();
        const i = rows.findIndex(r => r.x === x);
        if (i >= 0) rows.splice(i, 1);
      });
      rows.push({ x, y });
    };
    addRow();
    addRow();
    const addBtn = wrap.createEl('button', { text: '➕ Точка', cls: 'tn-btn tn-btn-ghost' });
    addBtn.addEventListener('click', addRow);
    return {
      getPoints: () => rows
        .map(r => ({ x: parseFloat(r.x.value), y: parseFloat(r.y.value) }))
        .filter(p => !Number.isNaN(p.x) && !Number.isNaN(p.y)),
    };
  }

  /** Форма новой записи журнала — поля, заданные в конфигураторе ВЫБРАННОГО метода
   * (calibration_attributes), плюс универсальные системные поля (Температура
   * воздуха в лаборатории/Атмосферное давление/Влажность воздуха — одни и те же
   * для ЛЮБОГО метода, тот же принцип, что у системных атрибутов обычных
   * результатов испытаний). Оборудование «Основное» сразу для нескольких методов —
   * select метода, переключение перестраивает динамические поля. */
  private renderEquipmentCalibrationForm(container: HTMLElement, eq: Equipment, mainMethodIds: number[]): void {
    const form = container.createDiv({ cls: 'tn-lims-series-form' });
    form.createDiv({ cls: 'tn-lims-meta' }).setText('Дата калибровки:');
    const dateInp = form.createEl('input', { attr: { type: 'date' }, cls: 'tn-lims-input' });

    let methodSelect: HTMLSelectElement | undefined;
    if (mainMethodIds.length > 1) {
      form.createDiv({ cls: 'tn-lims-meta' }).setText('Метод (чьи параметры калибровки использовать):');
      methodSelect = form.createEl('select', { cls: 'tn-lims-input' });
      for (const mid of mainMethodIds) methodSelect.createEl('option', { value: String(mid), text: this.methodName(mid) });
    }
    const currentMethodId = (): number => (methodSelect ? Number(methodSelect.value) : mainMethodIds[0]);

    form.createDiv({ cls: 'tn-lims-meta' }).setText('Температура воздуха в лаборатории / Атмосферное давление / Влажность воздуха:');
    const envRow = form.createDiv({ cls: 'tn-lims-flex' });
    const tempInp = envRow.createEl('input', { attr: { type: 'text', placeholder: 'Температура' }, cls: 'tn-lims-input' });
    const presInp = envRow.createEl('input', { attr: { type: 'text', placeholder: 'Давление' }, cls: 'tn-lims-input' });
    const moistInp = envRow.createEl('input', { attr: { type: 'text', placeholder: 'Влажность' }, cls: 'tn-lims-input' });

    const attrsDiv = form.createDiv();
    let attrInputs: Array<{ id: string; getValue: () => unknown }> = [];
    const redrawAttrs = (): void => {
      attrsDiv.empty();
      attrInputs = [];
      if (mainMethodIds.length === 0) return;
      const cfg = this.methodConfigOf(currentMethodId());
      if (cfg.calibration_attributes.length > 0) attrsDiv.createDiv({ cls: 'tn-lims-meta' }).setText('Атрибуты калибровки метода:');
      for (const attr of cfg.calibration_attributes) {
        const row = attrsDiv.createDiv({ cls: 'tn-lims-flex' });
        row.createSpan({ text: attr.name + ':', cls: 'tn-lims-meta' });
        // "curve" (2026-08-28, WP1) — набор точек калибровочной кривой (x→y), не одно
        // число: таблица строк вместо одного <input>, см. renderCurvePointsField.
        if (attr.data_type === 'curve') {
          const { getPoints } = this.renderCurvePointsField(row);
          attrInputs.push({ id: attr.id, getValue: getPoints });
          continue;
        }
        const inputType = attr.data_type === 'date' ? 'date' : attr.data_type === 'int' || attr.data_type === 'float' ? 'number' : 'text';
        const inp = row.createEl('input', { attr: { type: inputType }, cls: 'tn-lims-input' });
        attrInputs.push({ id: attr.id, getValue: () => inp.value.trim() });
      }
    };
    redrawAttrs();
    methodSelect?.addEventListener('change', redrawAttrs);

    form.createDiv({ cls: 'tn-lims-meta' }).setText('Результат:');
    const resultInp = form.createEl('input', { attr: { type: 'text', placeholder: 'Результат' }, cls: 'tn-lims-input' });
    const fileInp = form.createEl('input', { attr: { type: 'file' } });
    const addBtn = form.createEl('button', { text: '➕ Добавить запись', cls: 'tn-btn tn-btn-primary' });
    addBtn.addEventListener('click', async () => {
      if (!dateInp.value) { new Notice('Укажите дату калибровки'); return; }
      const values: Record<string, unknown> = {};
      for (const { id, getValue } of attrInputs) {
        const v = getValue();
        if (typeof v === 'string') {
          if (v) values[id] = v;
        } else if (Array.isArray(v) && v.length > 0) {
          values[id] = v;
        }
      }
      try {
        const file = fileInp.files?.[0];
        await this.plugin.syncService.createEquipmentCalibration(eq.id, {
          calibratedAt: dateInp.value,
          methodId: mainMethodIds.length > 0 ? currentMethodId() : undefined,
          ambTemp: tempInp.value.trim(),
          ambPres: presInp.value.trim(),
          ambMoist: moistInp.value.trim(),
          values,
          result: resultInp.value.trim(),
        }, file ? { data: await file.arrayBuffer(), fileName: file.name } : undefined);
        new Notice('Запись добавлена');
        // Точечно перерисовываем только блок калибровки (журнал + пересчитанный
        // next_calibration) в тот же container, не весь список оборудования.
        const [methodLinks, fresh] = await Promise.all([
          this.plugin.syncService.listEquipmentMethods(eq.id),
          this.plugin.syncService.listEquipment().then(list => list.find(e => e.id === eq.id)),
        ]);
        if (fresh) { eq.next_calibration = fresh.next_calibration; eq.last_calibration = fresh.last_calibration; }
        container.empty();
        void this.renderEquipmentCalibrationBlock(container, eq, methodLinks);
      } catch (e: unknown) {
        new Notice(`Ошибка: ${errorMessage(e)}`);
      }
    });
  }

  private renderEquipmentForm(): void {
    const form = this.bodyEl.createDiv({ cls: 'tn-lims-series-form' });
    const row = form.createDiv({ cls: 'tn-lims-flex' });
    const code = row.createEl('input', { attr: { type: 'text', placeholder: 'Код (инвентарный)' }, cls: 'tn-lims-input' });
    const name = row.createEl('input', { attr: { type: 'text', placeholder: 'Название' }, cls: 'tn-lims-input' });
    const serial = row.createEl('input', { attr: { type: 'text', placeholder: 'Заводской номер' }, cls: 'tn-lims-input' });
    const location = row.createEl('input', { attr: { type: 'text', placeholder: 'Расположение' }, cls: 'tn-lims-input' });
    const responsible = row.createEl('input', { attr: { type: 'text', placeholder: 'Ответственный' }, cls: 'tn-lims-input' });
    const row2 = form.createDiv({ cls: 'tn-lims-flex' });
    const range = row2.createEl('input', {
      attr: { type: 'text', placeholder: 'Диапазон измерений (для СИ)' }, cls: 'tn-lims-input',
    });
    const accuracy = row2.createEl('input', {
      attr: { type: 'text', placeholder: 'Погрешность / класс точности / цена деления' }, cls: 'tn-lims-input',
    });
    // Лаборатория (2026-09-04) — явная привязка, см. Equipment.lab_id.
    const labSelect = row2.createEl('select', { cls: 'tn-lims-select' });
    labSelect.createEl('option', { value: '0', text: '— Не привязано —' });
    for (const lab of this.labs) labSelect.createEl('option', { value: String(lab.id), text: lab.name || lab.code });
    const addBtn = row.createEl('button', { text: '➕ Добавить', cls: 'tn-btn tn-btn-primary' });
    addBtn.addEventListener('click', async () => {
      if (!code.value.trim() || !name.value.trim()) { new Notice('Укажите код и название'); return; }
      try {
        const labId = Number(labSelect.value);
        await this.plugin.syncService.createEquipment({
          code: code.value.trim(), name: name.value.trim(),
          serial_number: serial.value.trim() || undefined,
          measurement_range: range.value.trim() || undefined,
          accuracy: accuracy.value.trim() || undefined,
          location: location.value.trim() || undefined,
          responsible: responsible.value.trim() || undefined,
          lab_id: labId > 0 ? labId : undefined,
        });
        new Notice('Оборудование добавлено');
        await this.renderEquipment();
      } catch (e: unknown) {
        new Notice(`Ошибка: ${errorMessage(e)}`);
      }
    });
  }

  /** Сотрудники лаборатории — глобальный admin+, либо lab_admin ИМЕННО текущей
   * лабы (2026-08-24, делегированные полномочия: lab_admin теперь полноценный
   * руководитель своей лабы, не синоним lab_operator — см. lab-service kanban.go/
   * requireLabAdminOf). Роль каждого сотрудника редактируется на месте (select) —
   * раньше единственным способом сменить роль было удалить и добавить заново. */
  private async renderLabMembers(): Promise<void> {
    if (!this.labId) {
      this.bodyEl.createDiv({ cls: 'tn-lims-meta tn-lims-p24' }).setText('Выберите лабораторию.');
      return;
    }
    this.bodyEl.createDiv({ cls: 'tn-lims-meta', text: 'Загрузка…' });
    try {
      const roster = await this.fetchLabRoster(this.labId);
      const isLabAdmin = this.myRoleIn(roster) === 'lab_admin';
      if (!this.canAdmin && !isLabAdmin) {
        this.bodyEl.empty();
        this.bodyEl.createDiv({ cls: 'tn-lims-meta tn-lims-p24' }).setText(
          'Раздел доступен только руководителю лаборатории (администратору или lab_admin этой лабы).'
        );
        return;
      }
      const members = roster.filter(m => m.lab_id === this.labId);
      this.bodyEl.empty();
      this.renderLabMemberForm();
      if (members.length === 0) {
        this.bodyEl.createDiv({ cls: 'tn-lims-meta tn-lims-p24' }).setText('Сотрудников пока нет.');
        return;
      }
      const table = this.bodyEl.createEl('table', { cls: 'tn-table' });
      const thead = table.createEl('thead').createEl('tr');
      for (const h of ['E-mail', 'Роль', '']) thead.createEl('th').setText(h);
      const tbody = table.createEl('tbody');
      for (const m of members) {
        const tr = tbody.createEl('tr');
        tr.createEl('td').setText(m.email);
        const roleSelect = tr.createEl('td').createEl('select', { cls: 'tn-lims-select' });
        for (const [v, l] of LAB_MEMBER_ROLE_LABELS) roleSelect.createEl('option', { value: v, text: l });
        roleSelect.value = m.role;
        roleSelect.addEventListener('change', async () => {
          try {
            await this.plugin.syncService.setLabMember(m.lab_id, m.email, roleSelect.value);
            new Notice(`Роль ${m.email} обновлена`);
            await this.renderLabMembers();
          } catch (e: unknown) {
            new Notice(`Ошибка: ${errorMessage(e)}`);
          }
        });
        const removeBtn = tr.createEl('td').createEl('button', { text: '✖ Убрать', cls: 'tn-btn tn-btn-ghost' });
        removeBtn.addEventListener('click', async () => {
          if (!window.confirm(`Убрать «${m.email}» из лаборатории?`)) return;
          try {
            await this.plugin.syncService.removeLabMember(m.lab_id, m.email);
            new Notice('Сотрудник удалён');
            await this.renderLabMembers();
          } catch (e: unknown) {
            new Notice(`Ошибка: ${errorMessage(e)}`);
          }
        });
      }
    } catch (e: unknown) {
      this.bodyEl.empty();
      this.bodyEl.createDiv({ cls: 'tn-lims-error' }).setText(`Ошибка: ${errorMessage(e)}`);
    }
  }

  private renderLabMemberForm(): void {
    const form = this.bodyEl.createDiv({ cls: 'tn-lims-series-form' });
    const row = form.createDiv({ cls: 'tn-lims-flex' });
    const email = row.createEl('input', { attr: { type: 'text', placeholder: 'E-mail сотрудника' }, cls: 'tn-lims-input' });
    const roleSelect = row.createEl('select', { cls: 'tn-lims-select' });
    for (const [v, l] of LAB_MEMBER_ROLE_LABELS) roleSelect.createEl('option', { value: v, text: l });
    const addBtn = row.createEl('button', { text: '➕ Добавить', cls: 'tn-btn tn-btn-primary' });
    addBtn.addEventListener('click', async () => {
      if (!email.value.trim() || !this.labId) { new Notice('Укажите e-mail и выберите лабораторию'); return; }
      try {
        await this.plugin.syncService.setLabMember(this.labId, email.value.trim(), roleSelect.value);
        new Notice('Сотрудник добавлен');
        await this.renderLabMembers();
      } catch (e: unknown) {
        new Notice(`Ошибка: ${errorMessage(e)}`);
      }
    });
  }

  private methodConfigOf(methodId: number): MethodConfig {
    const m = this.plugin.methods.find(md => md.id === methodId);
    return {
      formulas: Array.isArray(m?.formulas) ? m.formulas : [],
      classification: Array.isArray(m?.classification) ? m.classification : [],
      chart_configs: Array.isArray(m?.chart_configs) ? m.chart_configs : [],
      input_parameters: Array.isArray(m?.input_parameters) ? m.input_parameters : [],
      presentation: m?.presentation && Array.isArray(m.presentation.blocks) ? m.presentation : { blocks: [] },
      operator_form: m?.operator_form && Array.isArray(m.operator_form.fields) ? m.operator_form : { fields: [] },
      calibration_attributes: Array.isArray(m?.calibration_attributes) ? m.calibration_attributes : [],
      calibration_operator_form: m?.calibration_operator_form && Array.isArray(m.calibration_operator_form.fields)
        ? m.calibration_operator_form : { fields: [] },
      report_instruction: m?.report_instruction || '',
    };
  }

  /** Достаёт массив "сырых" атрибутов из вставленного JSON — три распознаваемых
   * формата: (1) уже массив атрибутов; (2) объект-обёртка с полем attributes/
   * input_parameters (напр. выгрузка целого метода); (3) — 2026-08-22, по
   * практике — плоский объект ПРИМЕРА результата (архивное письмо email-импорта:
   * ключ = raw-имя поля, значение = пример измерения) — в этом случае атрибуты
   * не заданы явно, а ВЫВОДЯТСЯ из ключей/значений (см. inferAttributesFromSample).
   * null — только если вообще не удалось трактовать ни так, ни так. */
  private extractAttributeArray(parsed: unknown): unknown[] | null {
    if (Array.isArray(parsed)) return parsed;
    if (parsed && typeof parsed === 'object') {
      const obj = parsed as Record<string, unknown>;
      if (Array.isArray(obj.attributes)) return obj.attributes;
      if (Array.isArray(obj.input_parameters)) return obj.input_parameters;
      // плоский объект без обёртки — трактуем как пример result-payload
      return this.inferAttributesFromSample(obj);
    }
    return null;
  }

  /** Поля письма email-импорта, которые НЕ становятся generic-атрибутами — либо
   * маршрутизация (type/method/ID/series_num/aim_indicator), либо уже есть свои
   * колонки на MeasurementResult (photo_before/photo_after), см. resultMetaFields
   * в email_ingest.go (тот же список, серверная сторона). */
  private static readonly SAMPLE_SKIP_KEYS = new Set([
    'type', 'method', 'id', 'series_num', 'aim_indicator',
    'photo_before', 'photo_after', 'source_file', 'timestamp',
  ]);

  /** ЗЕРКАЛО server_back/lab-service/email_ingest.go canonicalFieldNames — держать
   * в синхроне вручную. Raw-имя письма переименовывается сервером ДО попадания в
   * values, поэтому при выводе атрибута из примера письма нужно угадывать id по
   * уже каноническому имени, а не по сырому ключу — иначе реальные результаты
   * никогда не попадут в атрибут с "правильным" на вид, но не тем id. */
  private static readonly CANONICAL_FIELD_NAMES: Record<string, string> = {
    Comb_lenth_1: 'comb_length_1', Comb_lenth_2: 'comb_length_2',
    Comb_lenth_3: 'comb_length_3', Comb_lenth_4: 'comb_length_4',
    sampels_in_date: 'samples_in_date', flam_date_material_in: 'samples_in_date',
    flam_fixation: 'mounting_method', flam_subst: 'substrate',
    flam_inventor: 'inventor', additional_inf: 'additional_info',
    flam_additional_inf: 'additional_info', flam_exp_date: 'exp_date',
    flam_rep_date: 'report_date',
  };

  /** Выводит черновик атрибутов из ПРИМЕРА значений (плоский объект "имя поля" →
   * "значение") — практичнее, чем требовать от пользователя написать полное
   * определение атрибута вручную: вставил реальное письмо результата — получил
   * черновик атрибутов с угаданным типом данных по значению, дальше правишь как
   * обычно. id/name — сам ключ (в реальных письмах уже осмысленное raw-имя). */
  private inferAttributesFromSample(sample: Record<string, unknown>): unknown[] {
    const out: unknown[] = [];
    for (const [key, value] of Object.entries(sample)) {
      if (LimsView.SAMPLE_SKIP_KEYS.has(key.toLowerCase())) continue;
      // raw-имя может быть переименовано сервером (canonicalFieldNames) ДО того,
      // как попадёт в values — атрибут заводим сразу под тем именем, под которым
      // реальные результаты и придут, иначе они пройдут мимо.
      const id = LimsView.CANONICAL_FIELD_NAMES[key] || key;
      out.push({
        id,
        name: key,
        data_type: this.guessDataType(value),
        fill_method: 'manual',
        level: 'experiment',
      });
    }
    return out;
  }

  /** Угадывает data_type атрибута по примеру значения — пустая строка (часто
   * встречается в письмах прибора, см. json_attr.md) не даёт сигнала, дефолт text. */
  private guessDataType(value: unknown): AttributeDataType {
    if (typeof value === 'boolean') return 'boolean';
    if (typeof value === 'number') return Number.isInteger(value) ? 'int' : 'float';
    if (typeof value !== 'string') return 'text';
    const v = value.trim();
    if (!v) return 'text';
    if (/^(да|нет)$/i.test(v)) return 'boolean';
    if (/^-?\d+$/.test(v)) return 'int';
    if (/^-?\d+[.,]\d+$/.test(v)) return 'float';
    if (/^\d{4}-\d{2}-\d{2}$/.test(v) || /^\d{2}\.\d{2}\.\d{4}$/.test(v)) return 'date';
    if (/^\d{1,2}:\d{2}(:\d{2})?$/.test(v)) return 'time';
    return 'text';
  }

  /** Показывает HTML протокола/выписки/краткого вида в настоящей Obsidian Modal
   * (2026-08-23) — раньше вставляла обычный div прямо в bodyEl без singleton-
   * контроля, из-за чего повторные клики по кнопкам вида (или клик по нескольким
   * подряд) плодили накладывающиеся друг на друга div'ы, не закрываемые ни ESC,
   * ни кликом по фону ("плодятся много экземпляров вывода"). Теперь закрывает
   * предыдущую открытую модалку протокола перед тем, как открыть новую. */
  private showHtmlModal(req: LimsRequest, html: string, onDownloadDocx: () => void): void {
    this.openProtocolModal?.close();
    const modal = new ProtocolHtmlModal(this.app, req, html, onDownloadDocx);
    this.openProtocolModal = modal;
    modal.open();
  }

  /** График калибровочной кривой (2026-08-28, WP1) — по клику «📈» в журнале
   * калибровок (см. renderEquipmentCalibrationBlock). Живая жалоба пользователя:
   * раньше массив точек показывался как "[object Object],..." и посмотреть график
   * было вообще негде — эндпоинт на сервере уже был готов, не хватало клиента. */
  private async showCalibrationCurveChart(
    equipmentId: number, calibrationId: number, attrId: string, attrName: string,
  ): Promise<void> {
    const modal = new ImageModal(this.app, attrName);
    modal.open();
    try {
      const dataUrl = await this.plugin.syncService.getCalibrationCurveChartDataUrl(equipmentId, calibrationId, attrId);
      modal.setImage(dataUrl);
    } catch (e: unknown) {
      modal.setError(`Не удалось загрузить график: ${errorMessage(e)}`);
    }
  }

  private downloadDocx(base64Data: string, fileName: string): void {
    try {
      downloadBase64File(base64Data, fileName, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    } catch (e: unknown) {
      new Notice(`Ошибка скачивания: ${errorMessage(e)}`);
    }
  }

  private parseValues(input: string): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const part of input.split(';')) {
      const [k, ...rest] = part.split('=');
      const key = (k || '').trim();
      const val = rest.join('=').trim();
      if (!key) continue;
      if (val === '') continue;
      const num = Number(val);
      out[key] = Number.isNaN(num) ? val : num;
    }
    return out;
  }

  private fmt(v: unknown): string {
    if (v === undefined || v === null) return '—';
    if (typeof v === 'object') return JSON.stringify(v);
    return String(v);
  }

  private get canEdit(): boolean {
    return this.myRole !== '';
  }

  /** Admin+ (app-level, включая superadmin) — глобально разрешено всё, что ниже
   * дополнительно открыто lab_admin ТОЛЬКО для своей лабы (2026-08-24,
   * делегированные полномочия — по прямому запросу пользователя: lab_admin должен
   * быть реальным админом своей лабы, а не синонимом lab_operator): конфиг/
   * создание/удаление методов своей лабы, сотрудники своей лабы (любая роль, в
   * т.ч. назначение другого lab_admin), роль «руководителя» в Kanban-доске своей
   * лабы. Точная lab_admin/lab_auditor роль текущего пользователя для конкретной
   * лабы — через fetchLabRoster/myRoleIn (GET /lab-members?lab_id= доступен
   * любому участнику лабы, не только admin — см. lims_refs.go
   * handleListLabMembers); за пределами своей лабы у lab_admin прав нет — там
   * решает именно этот геттер (глобальная роль). */
  private get canAdmin(): boolean {
    return this.myRole === 'admin' || this.myRole === 'superadmin';
  }

  /** Editor+ (app-level, включая admin/superadmin) — испытатели/оборудование. */
  private get canEditRefs(): boolean {
    return this.myRole === 'editor' || this.myRole === 'admin' || this.myRole === 'superadmin';
  }
}

/** Простое модальное окно для одной картинки (2026-08-28, WP1 — график калибровочной
 * кривой) — открывается сразу с индикатором загрузки, setImage/setError заполняют
 * его по прилёту data: URL (см. LimsView.showCalibrationCurveChart). */
class ImageModal extends Modal {
  private bodyDiv?: HTMLElement;

  constructor(app: App, private title: string) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText(this.title);
    this.bodyDiv = this.contentEl.createDiv({ cls: 'tn-lims-meta' });
    this.bodyDiv.setText('Загрузка графика…');
  }

  setImage(dataUrl: string): void {
    if (!this.bodyDiv) return;
    this.bodyDiv.empty();
    this.bodyDiv.createEl('img', { attr: { src: dataUrl, style: 'max-width: 100%;' } });
  }

  setError(message: string): void {
    if (!this.bodyDiv) return;
    this.bodyDiv.empty();
    this.bodyDiv.addClass('tn-lims-error');
    this.bodyDiv.setText(message);
  }
}

/** Возвращается renderMethodConfigForm — MethodConfigModal.close() использует
 * это для защиты от потери несохранённых правок при случайном закрытии окна
 * (крестик/Esc/клик вне модалки — все идут через close(), см. ниже). */
export interface MethodConfigHandle {
  isDirty(): boolean;
  save(): Promise<boolean>;
}

/** Протокол/выписка/краткий вид в настоящей Obsidian Modal (2026-08-23) —
 * заменила plain div, вставлявшийся прямо в bodyEl без singleton-контроля (см.
 * LimsView.showHtmlModal). onClose закрывает через встроенный механизм Modal
 * (крестик/Esc/клик по фону), в отличие от старой ручной кнопки ✖. */
class ProtocolHtmlModal extends Modal {
  constructor(app: App, private req: LimsRequest, private html: string, private onDownloadDocx: () => void) {
    super(app);
  }

  onOpen(): void {
    this.modalEl.addClass('tn-lims-protocol-modal');
    this.titleEl.setText(`Протокол № ${fullRequestNumber(this.req)}`);
    const iframe = this.contentEl.createEl('iframe', { attr: { sandbox: '' }, cls: 'tn-lims-iframe' });
    iframe.setAttr('srcdoc', this.html);
    const docxBtn = this.contentEl.createEl('button', { text: 'Скачать DOCX', cls: 'tn-btn tn-btn-ghost' });
    docxBtn.addEventListener('click', () => this.onDownloadDocx());
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

/** Конфигуратор метода в отдельном окне (2026-08-22, по просьбе пользователя —
 * раньше форма разворачивалась прямо под карточкой метода в списке; «Сохранить»
 * вызывал полный renderMethods() списка, который стирал bodyEl вместе с этой
 * инлайн-формой — окно визуально «сворачивалось», хотя данные сохранялись
 * верно. Modal рендерится вне bodyEl, поэтому renderMethods() в фоне его больше
 * не трогает — форма остаётся открытой сколько угодно после сохранения. */
class MethodConfigModal extends Modal {
  private view: LimsView;
  private methodId: number;
  private handle: MethodConfigHandle | null = null;

  constructor(view: LimsView, methodId: number) {
    super(view.app);
    this.view = view;
    this.methodId = methodId;
    this.modalEl.addClass('tn-lims-config-modal');
  }

  onOpen(): void {
    const method = this.view.plugin.methods.find(m => m.id === this.methodId);
    this.titleEl.setText(method ? `Конфигурация метода: ${method.code} — ${method.name || 'без названия'}` : 'Конфигурация метода');
    this.handle = this.view.renderMethodConfigForm(this.contentEl, this.methodId);
  }

  /** Перехватывает ЛЮБОЕ закрытие (крестик/Esc/клик вне модалки — Obsidian
   * прогоняет их все через close()) — без этого правки терялись без
   * предупреждения при случайном закрытии (прямой запрос пользователя,
   * 2026-08-23: "нет защиты от выхода без сохранения, нужно сделать"). */
  close(): void {
    if (this.handle?.isDirty()) {
      new UnsavedChangesModal(
        this.app,
        () => { void this.handle!.save().then(ok => { if (ok) super.close(); }); },
        () => super.close(),
      ).open();
      return;
    }
    super.close();
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

/** Три варианта при попытке закрыть конфигуратор метода с несохранёнными
 * правками (2026-08-23) — сохранить/закрыть без сохранения/остаться. */
class UnsavedChangesModal extends Modal {
  private onSave: () => void;
  private onDiscard: () => void;

  constructor(app: App, onSave: () => void, onDiscard: () => void) {
    super(app);
    this.onSave = onSave;
    this.onDiscard = onDiscard;
  }

  onOpen(): void {
    this.titleEl.setText('Есть несохранённые изменения');
    this.contentEl.createDiv({ cls: 'tn-lims-meta' }).setText(
      'Сохранить изменения в конфигурации метода перед закрытием?',
    );
    const row = this.contentEl.createDiv({ cls: 'tn-lims-flex tn-lims-mt8' });
    const saveBtn = row.createEl('button', { text: '💾 Сохранить и закрыть', cls: 'tn-btn tn-btn-primary' });
    saveBtn.addEventListener('click', () => { this.close(); this.onSave(); });
    const discardBtn = row.createEl('button', { text: 'Закрыть без сохранения', cls: 'tn-btn tn-btn-ghost' });
    discardBtn.addEventListener('click', () => { this.close(); this.onDiscard(); });
    const cancelBtn = row.createEl('button', { text: 'Отмена', cls: 'tn-btn tn-btn-ghost' });
    cancelBtn.addEventListener('click', () => this.close());
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

/** Выбор исполнителя при перетаскивании карточки в «В работу»/«В работе»
 * (2026-09-29): дроп теперь принимает вся колонка целиком (не ячейка
 * конкретного испытателя, см. renderPerTesterKanbanColumn) — эта модалка
 * закрывает вопрос «кому назначить». Показывается только руководителю;
 * испытателю выбирать не из чего (см. onDrop в renderPerTesterKanbanColumn),
 * поэтому у него модалка не открывается вовсе. */
class AssigneeModal extends Modal {
  constructor(
    app: App,
    private columnTitle: string,
    private testers: LabMember[],
    private currentAssignee: string,
    private onPick: (email: string) => void,
  ) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText(`Кому назначить — «${this.columnTitle}»?`);
    const list = this.contentEl.createDiv({ cls: 'tn-lims-assignee-modal-list' });
    const renderOption = (label: string, email: string): void => {
      const isCurrent = email === this.currentAssignee;
      const btn = list.createEl('button', {
        text: isCurrent ? `${label} — текущий` : label,
        cls: 'tn-btn tn-btn-ghost tn-lims-assignee-modal-btn',
      });
      if (isCurrent) btn.addClass('tn-lims-assignee-modal-btn--current');
      btn.addEventListener('click', () => { this.close(); this.onPick(email); });
    };
    for (const tester of this.testers) renderOption(tester.email, tester.email);
    renderOption('Не назначено', '');
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
