import { Plugin, WorkspaceLeaf } from 'obsidian';
import { LimsSyncService } from './services/sync.service';
import { LimsLlmAssist } from './services/llm-assist.service';
import { LimsView, SBE_LIMS_VIEW_TYPE } from './ui/lims-view';
import { LimsSettingsTab } from './ui/settings-tab';
import { getService, publishService, unpublishService } from '../../sbe-core/src/bridge';
import { errorMessage } from '../../sbe-core/src/utils/errors';
import type { SbeLimsApi } from '../../sbe-core/src/types';
import type { LabMethod } from './types/lims';

export interface SbeLimsSettings {
  apiUrl: string;
  /** Модель для sbe-llm (сам sbe-llm модель не хранит — её выбирает каждый
   * потребитель, см. llmModel в sbe-mailer/sbe-presentations). Без модели
   * шлюз chadgpt.ru может отвечать не тем форматом, который ждёт клиент. */
  llmModel: string;
  /** Последняя версия, о которой опубликована новость в ЦУП (2026-08-22,
   * см. announceUpdate ниже) — не даёт публиковать новость на каждый запуск. */
  lastAnnouncedVersion?: string;
  /** Выбранный человеком порядок списка заявок (2026-10-03): 'default' —
   * правило по фильтру статуса, иначе поле+направление (см. RequestSortKey в
   * sbe-core/src/utils/request-sort.ts). Хранится как preference, переживает
   * перезапуск. */
  requestSort?: string;
}

const DEFAULT_SETTINGS: SbeLimsSettings = {
  apiUrl: 'https://epyur.fvds.ru',
  // Пусто — модель подставит сервер: на общем ключе организации назначенную
  // администратором, на личном — умолчание провайдера. Список моделей — в настройках.
  llmModel: '',
};

export default class SbeLimsPlugin extends Plugin {
  settings!: SbeLimsSettings;
  syncService!: LimsSyncService;
  llmAssist!: LimsLlmAssist;
  /** Кэш методов (из pull) для отображения. */
  methods: LabMethod[] = [];

  async onload(): Promise<void> {
    await this.loadSettings();
    this.syncService = new LimsSyncService(() => this.settings.apiUrl);
    this.llmAssist = new LimsLlmAssist(() => this.settings.llmModel);

    this.registerView(SBE_LIMS_VIEW_TYPE, (leaf: WorkspaceLeaf) => new LimsView(leaf, this));
    this.addSettingTab(new LimsSettingsTab(this.app, this));

    publishService<SbeLimsApi>('sbe-lims', {
      open: async () => {
        await this.activateView();
      },
    }, {
      version: this.manifest.version,
      name: this.manifest.name,
    });

    if (this.settings.lastAnnouncedVersion !== this.manifest.version) {
      void this.announceUpdateSafely(
        'В протокол добавлены готовые таблицы «Список оборудования» и «Список ' +
        'средств измерения». Строки берутся из справочника: основное оборудование ' +
        'метода и привязанные к нему приборы; колонки выбираются в группе ' +
        '«Оборудование и калибровка» — паспортные данные, поверка/аттестация, ' +
        'условия калибровки и атрибуты калибровки метода. В справочник ' +
        'оборудования добавлены заводской номер, диапазон измерений и погрешность ' +
        '(класс точности / цена деления).',
      );
    }
  }

  onunload(): void {
    unpublishService('sbe-lims');
  }

  /** Публикует в ЦУП («Новости») сообщение об обновлении плагина — один раз на
   * версию (см. правило в корневом AGENTS.md, добавлено 2026-08-22). Никогда
   * не должно мешать загрузке плагина, если ЦУП недоступен. */
  private async announceUpdateSafely(summary: string): Promise<void> {
    try {
      const apstore = await getService('sbe-apstore');
      await apstore.announceUpdate({
        appId: this.manifest.id,
        appName: this.manifest.name,
        version: this.manifest.version,
        summary,
      });
      this.settings.lastAnnouncedVersion = this.manifest.version;
      await this.saveSettings();
    } catch (e: unknown) {
      console.warn(`${this.manifest.name}: не удалось опубликовать новость об обновлении:`, errorMessage(e));
    }
  }

  /** Загружает справочник методов для подписей в интерфейсе. Вызывается при
   * открытии вида (initShell) и после правки методов. Отдельный запрос
   * /api/lab/methods, а не полный sync/pull: подписям нужен только каталог, а
   * pull тянет все видимые заявки/проекты/объекты и может упасть по таймауту,
   * оставив кэш пустым (#id вместо названия метода). */
  async refreshMethods(): Promise<void> {
    try {
      this.methods = await this.syncService.listMethods();
    } catch (e: unknown) {
      console.warn('ЛИМС: не удалось загрузить методы:', errorMessage(e));
    }
  }

  async loadSettings(): Promise<void> {
    const data = (await this.loadData() as Partial<SbeLimsSettings>) || {};
    this.settings = Object.assign({}, DEFAULT_SETTINGS, data);
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  async activateView(): Promise<void> {
    const { workspace } = this.app;
    const existing = workspace.getLeavesOfType(SBE_LIMS_VIEW_TYPE)[0];
    if (existing) {
      workspace.revealLeaf(existing);
      return;
    }
    const leaf = workspace.getLeaf(false);
    await leaf.setViewState({ type: SBE_LIMS_VIEW_TYPE, active: true });
    workspace.revealLeaf(leaf);
  }
}
