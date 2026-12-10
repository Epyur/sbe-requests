import { FileSystemAdapter, ItemView, Notice, WorkspaceLeaf } from 'obsidian';
import type SbeRequestsPlugin from '../main';
import type { AuditLogEntry, LabObject, LabProject, LabRequest, ObjectCharacteristics } from '../types/requests';
import { getService } from '../../../sbe-core/src/bridge';
import { errorMessage } from '../../../sbe-core/src/utils/errors';
import { downloadBase64File } from '../../../sbe-core/src/utils/download';
import { sortRequestsForList } from '../../../sbe-core/src/utils/request-sort';
import type { RequestSortKey } from '../../../sbe-core/src/utils/request-sort';
import { buildRequestNumbers } from '../../../sbe-core/src/utils/request-number';
import { renderHelpButton } from '../../../sbe-core/src/ui/help-modal';
import { REQUESTS_HELP } from './help';
import { mobileQrDataUrl, renderMobileQr } from '../utils/mobile-link';

export const SBE_REQUESTS_VIEW_TYPE = 'sbe-requests-view';

const STATUS_LABELS: Record<string, string> = {
  new: '🟢 Новая',
  received: '🔵 Принята',
  processing: '🟡 В работе',
  completed: '✅ Завершена',
};

/** Код метода → поле группы пожарной классификации в QRC
 * (groups.fire_characteristics.<field>.value, см. sync.service.getEknProduct) —
 * чем предзаполняется «Целевой показатель» для методов, где QRC хранит цель
 * испытания (2026-08-21). Другие методы (МП/КП/КИ) — только ручной выбор. */
const FIRE_GROUP_FIELD_BY_METHOD_CODE: Record<string, string> = {
  'ГГ': 'flame_group',
  'ГВ': 'flammability_gr',
  'РП': 'flame_spread_gr',
};

/** Расширения, которые Obsidian открывает встроенным просмотрщиком (как в sbe-documents). */
const OBSIDIAN_VIEWABLE = new Set([
  'md', 'pdf', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'txt', 'csv', 'html', 'htm',
]);

/** Экранирование для вставки текста в самодельный HTML печатного листа QR (см. printQrSheet). */
function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Ключи разделов дерева навигации (фасад, как в sbe-lims). */
type NavKey = 'requests' | 'groups' | 'references';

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
}

const NAV_GROUPS: NavGroup[] = [
  {
    id: 'req',
    icon: '📋',
    label: 'Заявки',
    items: [
      { key: 'requests', label: 'Все заявки', sub: 'Доступные вам заявки' },
    ],
  },
  {
    id: 'ctl',
    icon: '⚙️',
    label: 'Управление',
    items: [
      { key: 'groups', label: 'Группы', sub: 'Группы участников' },
      { key: 'references', label: 'Справочники', sub: 'Лаборатории, методы, объекты' },
    ],
  },
];

const PAGE_META: Record<NavKey, { title: string; sub: string }> = {
  requests: { title: 'Все заявки', sub: 'Доступные вам заявки' },
  groups: { title: 'Группы', sub: 'Группы участников и видимость заявок' },
  references: { title: 'Справочники', sub: 'Лаборатории, методы испытаний, объекты исследования' },
};

export class RequestsView extends ItemView {
  plugin: SbeRequestsPlugin;
  private containerElContent!: HTMLElement;
  private bodyEl!: HTMLElement;
  private navEl!: HTMLElement;
  private pageTitleEl!: HTMLElement;
  private pageSubEl!: HTMLElement;
  private crumbEl!: HTMLElement;
  private collapseLabel!: HTMLElement;
  private projectsEl!: HTMLElement;
  private key: NavKey = 'requests';
  private collapsed = false;
  private searchQuery = '';
  private searchTimeout: number | null = null;
  /** null — фильтр выключен (все заявки); 0 — только «Без проекта»; >0 — конкретный проект. */
  private selectedProjectId: number | null = null;
  /** Фильтр по объекту (переход из справочника «Объекты») — нужен из-за
   * объединения дублей объектов, 2026-08-21: у одного объекта может быть
   * много заявок. null — фильтр выключен. */
  private selectedObjectId: number | null = null;
  // ---- Панель фильтров (2026-09-04, прямой запрос пользователя) — отдельные
  // поля по категориям в дополнение к свободному searchQuery (тот матчит
  // название/объект). Каждый фильтр активен, только если не пуст; активные
  // фильтры комбинируются по И (см. filteredRequests). filterTimeout — общий
  // дебаунс-таймер для всех текстовых полей панели (тот же паттерн, что
  // searchTimeout у searchQuery).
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
   * (2026-09-21, прямой запрос пользователя; такой же фильтр заведён в ЛИМС и
   * в веб-портале). */
  private filterPriority = '';
  private filterTimeout: number | null = null;
  /** Когда последний раз синхронизация прошла удачно, и текст последнего отказа
   * (2026-09-21) — нужны только для разбора пустых справочников в форме заявки,
   * см. warnIfReferenceEmpty. В интерфейсе сами по себе не показываются. */
  private lastSyncOkAt: Date | null = null;
  private lastSyncError = '';
  private myRole = '';
  private myEmail = '';
  /** Выбранные заявки для пакетной печати листа QR-меток (id заявки). */
  private selectedForPrint = new Set<number>();

  constructor(leaf: WorkspaceLeaf, plugin: SbeRequestsPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType(): string {
    return SBE_REQUESTS_VIEW_TYPE;
  }

  getDisplayText(): string {
    return 'LogicLAB.Заявки';
  }

  getIcon(): string {
    return 'clipboard-list';
  }

  async onOpen(): Promise<void> {
    const container = this.contentEl;
    container.addClass('tn-req-container');
    this.containerElContent = container.createDiv({ cls: 'tn-req-app' });

    try {
      const me = await this.plugin.syncService.getMyPermission();
      this.myRole = me.hasAccess ? me.role : '';
      this.myEmail = me.email;
    } catch (e: unknown) {
      console.warn('Заявки: не удалось получить роль:', errorMessage(e));
      this.myRole = '';
      this.myEmail = '';
    }
    this.buildShell();
    this.syncNavActive();
    await this.renderPage();
  }

  refresh(): void {
    void this.renderPage();
  }

  // ---- Каркас ----

  private buildShell(): void {
    // шапка
    const topbar = this.containerElContent.createDiv({ cls: 'tn-req-topbar' });
    topbar.createDiv({ cls: 'tn-req-module-title', text: 'LogicLAB.Заявки' });
    this.crumbEl = topbar.createDiv({ cls: 'tn-req-crumb' });
    const spacer = topbar.createDiv({ cls: 'tn-req-spacer' });
    spacer.empty();
    if (this.canEdit) {
      const createBtn = topbar.createEl('button', { text: '＋ Создать', cls: 'tn-req-create' });
      createBtn.addEventListener('click', () => this.showCreateForm());
    }

    // главная область: сайдбар + контент
    const main = this.containerElContent.createDiv({ cls: 'tn-req-main' });

    const sidebar = main.createDiv({ cls: 'tn-req-sidebar' });

    // сворачивание
    const collapseBtn = sidebar.createDiv({ cls: 'tn-req-collapse' });
    collapseBtn.createSpan({ text: '▧' });
    this.collapseLabel = collapseBtn.createSpan({ cls: 'tn-req-collapse-lbl', text: 'Свернуть' });
    collapseBtn.addEventListener('click', () => this.toggleCollapse());

    // дерево навигации
    this.navEl = sidebar.createDiv({ cls: 'tn-req-nav' });
    this.buildNav();
    this.renderSidebarProjects();

    // панель управления: синхронизация и справка
    const actions = sidebar.createDiv({ cls: 'tn-req-sidebar-actions' });
    const syncBtn = actions.createEl('button', { cls: 'tn-req-nav-action' });
    syncBtn.createSpan({ text: '🔄' });
    syncBtn.createSpan({ cls: 'tn-req-nav-lbl', text: 'Синхронизация' });
    syncBtn.addEventListener('click', () => { void this.syncAndRender(); });
    // «Справка» — последним пунктом сайдбара, общее окно sbe-core (2026-09-17,
    // как в Фотобанке, Письмах и Документах). Раньше кнопка создавала заметку в
    // вольте — та отставала от версии плагина и у каждого была своя.
    renderHelpButton({
      container: actions,
      app: this.app,
      cls: 'tn-req-nav-action',
      labelCls: 'tn-req-nav-lbl',
      help: REQUESTS_HELP,
    });

    const content = main.createDiv({ cls: 'tn-req-content' });
    this.pageTitleEl = content.createEl('h1', { cls: 'tn-req-page-title' });
    this.pageSubEl = content.createDiv({ cls: 'tn-req-page-sub' });
    this.bodyEl = content.createDiv();
  }

  private buildNav(): void {
    this.navEl.empty();
    for (const group of NAV_GROUPS) {
      const grpBtn = this.navEl.createEl('button', { cls: 'tn-req-grp' });
      grpBtn.createSpan({ cls: 'tn-req-grp-ico', text: group.icon });
      grpBtn.createSpan({ cls: 'tn-req-grp-lbl', text: group.label });
      grpBtn.createSpan({ cls: 'tn-req-grp-chev', text: '▶' });
      grpBtn.addEventListener('click', () => {
        grpBtn.classList.toggle('open');
        grpBtn.classList.toggle('active');
      });

      const submenu = this.navEl.createDiv({ cls: 'tn-req-submenu' });
      for (const item of group.items) {
        const a = submenu.createEl('a', { cls: 'tn-req-nav-item', attr: { href: '#' } });
        a.createSpan({ cls: 'tn-req-nav-lbl', text: item.label });
        a.dataset.key = item.key;
        a.addEventListener('click', (ev) => {
          ev.preventDefault();
          this.key = item.key;
          // «Все заявки» из верхнего меню — сброс фильтров по проекту/объекту
          // (2026-09-03, жалоба пользователя): раньше клик по проекту в дереве
          // слева оставлял selectedProjectId выставленным навсегда, и «Все
          // заявки» после этого молча продолжал показывать только тот проект
          // (обычно первый в дереве, например OLD), а не реально все заявки.
          // selectedObjectId (переход из справочника «Объекты» — showRequestsForObject)
          // подвержен той же проблеме, сбрасываем заодно.
          if (item.key === 'requests') {
            this.selectedProjectId = null;
            this.selectedObjectId = null;
          }
          this.syncNavActive();
          void this.renderPage();
        });
      }
    }

    const firstGroup = this.navEl.querySelector('.tn-req-grp');
    if (firstGroup) {
      firstGroup.classList.add('open', 'active');
    }
    this.syncNavActive();
  }

  private toggleCollapse(): void {
    this.collapsed = !this.collapsed;
    this.containerElContent.classList.toggle('collapsed', this.collapsed);
    if (this.collapseLabel) {
      this.collapseLabel.setText(this.collapsed ? 'Развернуть' : 'Свернуть');
    }
  }

  private syncNavActive(): void {
    this.navEl.querySelectorAll('.tn-req-nav-item').forEach((el) => {
      const navEl = el as HTMLElement;
      navEl.classList.toggle('active', navEl.dataset.key === this.key);
    });
  }

  /** Дерево проектов в сайдбаре (под навигацией). */
  private renderSidebarProjects(): void {
    this.projectsEl = this.navEl.createDiv({ cls: 'tn-req-projects' });
    this.rerenderSidebar();
  }

  private rerenderSidebar(): void {
    if (!this.projectsEl) return;
    this.projectsEl.empty();
    const projectsTitle = this.projectsEl.createDiv({ cls: 'tn-req-projects-title' });
    projectsTitle.createEl('span', { text: 'Проекты' });
    if (this.canEdit) {
      const addProject = projectsTitle.createEl('button', { text: '＋', cls: 'tn-btn tn-btn-ghost tn-req-btn-sm' });
      addProject.addEventListener('click', () => this.showCreateProjectForm());
    }
    this.renderProjectTree(this.projectsEl);
  }

  // ---- Страница ----

  private async renderPage(): Promise<void> {
    const meta = PAGE_META[this.key];
    this.crumbEl.setText(meta.title);
    this.pageTitleEl.setText(meta.title);
    this.pageSubEl.setText(meta.sub);

    this.clearPendingRerenders();
    this.bodyEl.empty();
    if (this.key === 'requests') {
      this.renderView();
    } else if (this.key === 'groups') {
      this.renderGroupsView();
    } else {
      this.renderReferencesView();
    }
  }

  /** Роль editor/admin/superadmin — можно создавать/редактировать заявки и справочники. */
  private get canEdit(): boolean {
    return this.myRole === 'editor' || this.myRole === 'admin' || this.myRole === 'superadmin';
  }

  private get isAdmin(): boolean {
    return this.myRole === 'admin' || this.myRole === 'superadmin';
  }

  /** Гасит отложенные перерисовки списка (2026-09-21).
   *
   * searchTimeout и filterTimeout заводятся при отрисовке списка и живут своей
   * жизнью. Уходя на карточку заявки или в форму, список стирали через
   * `container.empty()`, а таймеры не снимали — и сработавший через секунду
   * `renderView()` затирал уже открытую форму, возвращая на её место список.
   * Со стороны это выглядело как «форма сама закрылась»: набрал текст в
   * фильтре, быстро нажал «Редактировать» — и правка исчезла. */
  private clearPendingRerenders(): void {
    if (this.searchTimeout) {
      window.clearTimeout(this.searchTimeout);
      this.searchTimeout = null;
    }
    if (this.filterTimeout) {
      window.clearTimeout(this.filterTimeout);
      this.filterTimeout = null;
    }
  }

  /** Выбранный порядок списка заявок (2026-10-03): в настройках плагина,
   * переживает перезапуск. 'default' — прежнее правило по фильтру статуса. */
  private currentRequestSort(): RequestSortKey {
    const v = this.plugin.settings.requestSort;
    return v === 'created-asc' || v === 'created-desc'
      || v === 'completed-asc' || v === 'completed-desc' ? v : 'default';
  }

  private async setRequestSort(key: RequestSortKey): Promise<void> {
    this.plugin.settings.requestSort = key;
    await this.plugin.saveSettings();
    this.renderView();
  }

  private renderView(): void {
    this.clearPendingRerenders();
    const container = this.bodyEl;
    container.empty();

    if (this.selectedObjectId !== null) {
      const banner = container.createDiv({ cls: 'tn-req-meta tn-req-mb8' });
      banner.setText(`Показаны только заявки объекта «${this.objectName(this.selectedObjectId)}» `);
      const clearBtn = banner.createEl('button', { text: '✖ Сбросить', cls: 'tn-btn tn-btn-ghost tn-req-btn-sm' });
      clearBtn.addEventListener('click', () => {
        this.selectedObjectId = null;
        this.renderView();
      });
    }

    const searchInput = container.createEl('input', {
      attr: { type: 'text', placeholder: '🔍 Поиск по названию...' },
      cls: 'tn-req-input tn-req-mb8',
    });
    searchInput.value = this.searchQuery;
    searchInput.addEventListener('input', () => {
      this.searchQuery = searchInput.value;
      if (this.searchTimeout) window.clearTimeout(this.searchTimeout);
      this.searchTimeout = window.setTimeout(() => this.renderView(), 400);
    });

    // Панель фильтров (2026-09-04, прямой запрос пользователя) — отдельные
    // поля по категориям вместо одного общего текстового поля; активные
    // фильтры комбинируются по И (см. filteredRequests).
    const scheduleFilterRerender = (): void => {
      if (this.filterTimeout) window.clearTimeout(this.filterTimeout);
      // 1200мс (х3 от исходных 400) — по просьбе пользователя, не успевал
      // набрать текст в полях фильтра до перерисовки.
      this.filterTimeout = window.setTimeout(() => this.renderView(), 1200);
    };

    const filterBar = container.createDiv({ cls: 'tn-req-filterbar tn-req-mb8' });

    const dateGroup = filterBar.createDiv({ cls: 'tn-req-filter-group' });
    dateGroup.createEl('label', { text: 'Дата', cls: 'tn-req-filter-lbl' });
    const dateRow = dateGroup.createDiv({ cls: 'tn-req-filter-daterow' });
    const dateFromInput = dateRow.createEl('input', { attr: { type: 'date' }, cls: 'tn-req-input' });
    dateFromInput.value = this.filterDateFrom;
    dateRow.createSpan({ cls: 'tn-req-filter-date-sep', text: '—' });
    const dateToInput = dateRow.createEl('input', { attr: { type: 'date' }, cls: 'tn-req-input' });
    dateToInput.value = this.filterDateTo;
    dateFromInput.addEventListener('change', () => {
      this.filterDateFrom = dateFromInput.value;
      this.renderView();
    });
    dateToInput.addEventListener('change', () => {
      this.filterDateTo = dateToInput.value;
      this.renderView();
    });

    const methodGroup = filterBar.createDiv({ cls: 'tn-req-filter-group' });
    methodGroup.createEl('label', { text: 'Метод', cls: 'tn-req-filter-lbl' });
    const methodSelect = methodGroup.createEl('select', { cls: 'tn-req-select' });
    methodSelect.createEl('option', { value: '', text: '— Все —' });
    for (const m of this.plugin.requestsDb.getMethods()) {
      methodSelect.createEl('option', { value: String(m.id), text: `${m.code}${m.name ? ' — ' + m.name : ''}` });
    }
    methodSelect.value = this.filterMethodId !== null ? String(this.filterMethodId) : '';
    methodSelect.addEventListener('change', () => {
      this.filterMethodId = methodSelect.value ? Number(methodSelect.value) : null;
      this.renderView();
    });

    const statusGroup = filterBar.createDiv({ cls: 'tn-req-filter-group' });
    statusGroup.createEl('label', { text: 'Статус', cls: 'tn-req-filter-lbl' });
    const statusSelect = statusGroup.createEl('select', { cls: 'tn-req-select' });
    statusSelect.createEl('option', { value: 'all', text: 'Все' });
    statusSelect.createEl('option', { value: 'active', text: 'Активные' });
    statusSelect.createEl('option', { value: 'completed', text: 'Завершённые' });
    statusSelect.value = this.filterStatus;
    statusSelect.addEventListener('change', () => {
      this.filterStatus = statusSelect.value as 'all' | 'active' | 'completed';
      this.renderView();
    });

    const sortGroup = filterBar.createDiv({ cls: 'tn-req-filter-group' });
    sortGroup.createEl('label', { text: 'Сортировка', cls: 'tn-req-filter-lbl' });
    const sortSelect = sortGroup.createEl('select', { cls: 'tn-req-select' });
    sortSelect.createEl('option', { value: 'default', text: '— По умолчанию —' });
    sortSelect.createEl('option', { value: 'created-desc', text: 'Дата создания: сначала новые' });
    sortSelect.createEl('option', { value: 'created-asc', text: 'Дата создания: сначала старые' });
    sortSelect.createEl('option', { value: 'completed-desc', text: 'Дата завершения: сначала новые' });
    sortSelect.createEl('option', { value: 'completed-asc', text: 'Дата завершения: сначала старые' });
    sortSelect.value = this.currentRequestSort();
    sortSelect.addEventListener('change', () => {
      void this.setRequestSort(sortSelect.value as RequestSortKey);
    });

    const priorityGroup = filterBar.createDiv({ cls: 'tn-req-filter-group' });
    priorityGroup.createEl('label', { text: 'Важность', cls: 'tn-req-filter-lbl' });
    const priorityFilterSelect = priorityGroup.createEl('select', { cls: 'tn-req-select' });
    priorityFilterSelect.createEl('option', { value: '', text: 'Все' });
    priorityFilterSelect.createEl('option', { value: 'normal', text: 'Обычный' });
    priorityFilterSelect.createEl('option', { value: 'critical', text: 'Критический' });
    priorityFilterSelect.createEl('option', { value: 'blocker', text: 'Блокирующий' });
    priorityFilterSelect.value = this.filterPriority;
    priorityFilterSelect.addEventListener('change', () => {
      this.filterPriority = priorityFilterSelect.value;
      this.renderView();
    });

    const objNameGroup = filterBar.createDiv({ cls: 'tn-req-filter-group' });
    objNameGroup.createEl('label', { text: 'Название объекта', cls: 'tn-req-filter-lbl' });
    const objNameInput = objNameGroup.createEl('input', { attr: { type: 'text', placeholder: 'Название объекта' }, cls: 'tn-req-input' });
    objNameInput.value = this.filterObjectName;
    objNameInput.addEventListener('input', () => {
      this.filterObjectName = objNameInput.value;
      scheduleFilterRerender();
    });

    const idGroup = filterBar.createDiv({ cls: 'tn-req-filter-group' });
    idGroup.createEl('label', { text: 'Идентификатор', cls: 'tn-req-filter-lbl' });
    const idInput = idGroup.createEl('input', {
      attr: { type: 'text', placeholder: '№ заказчику / лаборатории / внешний / ID' }, cls: 'tn-req-input',
    });
    idInput.value = this.filterIdentifier;
    idInput.addEventListener('input', () => {
      this.filterIdentifier = idInput.value;
      scheduleFilterRerender();
    });

    const batchGroup = filterBar.createDiv({ cls: 'tn-req-filter-group' });
    batchGroup.createEl('label', { text: 'Партия', cls: 'tn-req-filter-lbl' });
    const batchInput = batchGroup.createEl('input', { attr: { type: 'text', placeholder: 'Номер партии' }, cls: 'tn-req-input' });
    batchInput.value = this.filterBatch;
    batchInput.addEventListener('input', () => {
      this.filterBatch = batchInput.value;
      scheduleFilterRerender();
    });

    const ownerGroup = filterBar.createDiv({ cls: 'tn-req-filter-group' });
    ownerGroup.createEl('label', { text: 'Заказчик', cls: 'tn-req-filter-lbl' });
    const ownerInput = ownerGroup.createEl('input', { attr: { type: 'text', placeholder: 'Email заказчика' }, cls: 'tn-req-input' });
    ownerInput.value = this.filterOwnerEmail;
    ownerInput.addEventListener('input', () => {
      this.filterOwnerEmail = ownerInput.value;
      scheduleFilterRerender();
    });

    const resetBtn = filterBar.createEl('button', { text: '✖ Сбросить фильтры', cls: 'tn-btn tn-btn-ghost tn-req-filter-reset' });
    resetBtn.addEventListener('click', () => {
      this.filterDateFrom = '';
      this.filterDateTo = '';
      this.filterMethodId = null;
      this.filterStatus = 'all';
      this.filterObjectName = '';
      this.filterIdentifier = '';
      this.filterBatch = '';
      this.filterOwnerEmail = '';
      this.renderView();
    });

    // Список заявок
    const requests = this.filteredRequests();

    // Печать листа QR для выбранных заявок (2026-08-27 — QR-этикетка на образец,
    // сканируется на мобильном при вводе результатов, см. mobile-link.ts).
    if (this.canEdit) {
      const validIds = new Set(requests.map(r => r.id));
      for (const id of Array.from(this.selectedForPrint)) if (!validIds.has(id)) this.selectedForPrint.delete(id);
      if (this.selectedForPrint.size > 0) {
        const printBar = container.createDiv({ cls: 'tn-req-flex tn-req-mb8' });
        const printBtn = printBar.createEl('button', {
          text: `🖶 Печать листа QR (${this.selectedForPrint.size})`, cls: 'tn-btn tn-btn-primary',
        });
        printBtn.addEventListener('click', () => {
          const chosen = requests.filter(r => this.selectedForPrint.has(r.id));
          void this.printQrSheet(chosen);
        });
        const clearBtn = printBar.createEl('button', { text: '✖ Снять выбор', cls: 'tn-btn tn-btn-ghost' });
        clearBtn.addEventListener('click', () => {
          this.selectedForPrint.clear();
          this.renderView();
        });
      }
    }

    const listDiv = container.createDiv({ cls: 'tn-req-list' });
    if (requests.length === 0) {
      const empty = listDiv.createDiv({ cls: 'tn-req-meta tn-req-p24' });
      empty.setText('Нет заявок. Нажмите «＋ Создать», чтобы создать.');
      return;
    }

    // Порядок — общее правило всех приложений (2026-09-17, см.
    // sbe-core/src/utils/request-sort.ts): без фильтра — по дате поступления,
    // «Активные» — сперва «В работе», затем «Принята», затем остальные,
    // «Завершённые» — по дате закрытия. Раньше список шёл по номеру
    // (number_year + number_seq), который зависит от года и лаборатории и с
    // реальным порядком поступления совпадает не всегда.
    const ordered = sortRequestsForList(requests, this.filterStatus, this.currentRequestSort());
    for (const r of ordered) {
      const card = listDiv.createDiv({ cls: 'tn-req-card' });
      card.addEventListener('click', () => this.renderRequestDetail(r));
      const head = card.createDiv({ cls: 'tn-req-card-head' });
      if (this.canEdit) {
        const cb = head.createEl('input', { attr: { type: 'checkbox' }, cls: 'tn-req-cb' });
        cb.checked = this.selectedForPrint.has(r.id);
        cb.addEventListener('click', (ev) => {
          ev.stopPropagation();
          if (cb.checked) this.selectedForPrint.add(r.id); else this.selectedForPrint.delete(r.id);
          this.renderView();
        });
      }
      // external_id в скобках рядом с номером (2026-08-29, прямой запрос
      // пользователя) — быстро сверять заявку со внешним номером в списке.
      head.createEl('h4', { text: `${r.customer_number || `#${r.id}`}${r.external_id ? ` (${r.external_id})` : ''}` });
      head.createSpan({ cls: 'tn-req-card-status', text: STATUS_LABELS[r.status] || r.status });
      const meta = card.createDiv({ cls: 'tn-req-card-meta' });
      meta.createSpan({ text: `🧪 ${this.methodName(r.method_id)}` });
      meta.createSpan({ text: `🔬 ${this.objectName(r.object_id)}` });
      meta.createSpan({ text: `📅 ${this.formatDate(r.updated_at)}` });
    }
  }

  /** Дерево проектов: «Без проекта» + корневые проекты (рекурсивно). */
  private renderProjectTree(container: HTMLElement): void {
    const projects = this.plugin.requestsDb.getProjects();
    const known = new Set(projects.map((p) => p.id));
    const childrenOf = new Map<number, LabProject[]>();
    const roots: LabProject[] = [];
    for (const p of projects) {
      // Родитель может отсутствовать в кэше: сервер с 2026-12-10 не отдаёт
      // закрытые проекты тем, у кого нет к ним доступа (а раньше показывал их
      // как предков видимых подпроектов). Такой проект рисуем корневым — иначе
      // он молча пропадал бы из дерева вместе со своими заявками.
      if (p.parent_id > 0 && known.has(p.parent_id)) {
        const list = childrenOf.get(p.parent_id) || [];
        list.push(p);
        childrenOf.set(p.parent_id, list);
      } else {
        roots.push(p);
      }
    }
    // Сначала новые, потом старые — общий принцип сортировки списков (2026-09-02,
    // прямой запрос пользователя); было по алфавиту названия, что для дерева,
    // растущего каждый день, выглядело как "непонятный порядок".
    const sortByNewest = (list: LabProject[]): LabProject[] =>
      [...list].sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
    const sortedRoots = sortByNewest(roots);
    for (const p of sortedRoots) childrenOf.set(p.id, sortByNewest(childrenOf.get(p.id) || []));

    const item = (label: string, projectId: number, depth: number, isRoot: boolean): void => {
      const row = container.createDiv({ cls: 'tn-req-tree-item' });
      if (depth > 0) row.dataset.depth = String(depth);
      row.createEl('span', { text: label });
      if (this.selectedProjectId === projectId) row.addClass('tn-req-tree-selected');
      row.addEventListener('click', () => {
        this.selectedProjectId = projectId;
        this.key = 'requests';
        this.syncNavActive();
        this.rerenderSidebar();
        void this.renderPage();
      });
      if (projectId > 0 && this.canEdit) {
        const proj = this.plugin.requestsDb.getProjects().find(p => p.id === projectId);
        if (proj && (proj.owner_email === this.myEmail || this.isAdmin)) {
          const editBtn = row.createEl('button', { text: '✎', cls: 'tn-btn tn-btn-ghost tn-req-btn-sm tn-req-tree-edit' });
          editBtn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            this.showEditProjectForm(proj);
          });
          const deleteBtn = row.createEl('button', { text: '🗑', cls: 'tn-btn tn-btn-ghost tn-req-btn-sm tn-req-tree-delete' });
          deleteBtn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            void this.deleteProject(proj);
          });
        }
      }
    };

    item('🗂 Без проекта', 0, 0, true);
    for (const root of sortedRoots) {
      item(`${root.code}${root.name ? ' — ' + root.name : ''}`, root.id, 0, true);
      this.renderSubtree(childrenOf, root.id, 1, item);
    }
  }

  private renderSubtree(
    childrenOf: Map<number, LabProject[]>,
    parentId: number,
    depth: number,
    item: (label: string, projectId: number, depth: number, isRoot: boolean) => void,
  ): void {
    const kids = childrenOf.get(parentId) || [];
    for (const k of kids) {
      item(`${k.code}${k.name ? ' — ' + k.name : ''}`, k.id, depth, false);
      this.renderSubtree(childrenOf, k.id, depth + 1, item);
    }
  }

  /** Удаление проекта (владелец/admin, кнопка 🗑 в дереве, 2026-09-04). Сервер
   * блокирует удаление 409 с русским сообщением, если на проект ещё ссылаются
   * заявки/подпроекты (см. lab-service projects.go handleDeleteProject) —
   * errorMessage(e) прокидывает этот текст как есть, а не общее "Ошибка". */
  private async deleteProject(proj: LabProject): Promise<void> {
    const label = `${proj.code}${proj.name ? ' — ' + proj.name : ''}`;
    if (!window.confirm(`Удалить проект «${label}»? Действие необратимо.`)) return;
    try {
      await this.plugin.syncService.deleteProject(proj.id);
      new Notice('Проект удалён');
      if (this.selectedProjectId === proj.id) this.selectedProjectId = null;
      await this.syncAndRender();
    } catch (e: unknown) {
      new Notice(`Ошибка: ${errorMessage(e)}`);
    }
  }

  private filteredRequests(): LabRequest[] {
    let requests = this.plugin.requestsDb.getAll();
    const q = this.searchQuery.trim().toLowerCase();
    if (q) requests = requests.filter(r =>
      r.title.toLowerCase().includes(q) || this.objectName(r.object_id).toLowerCase().includes(q));
    if (this.selectedProjectId === 0) {
      requests = requests.filter(r => r.project_id <= 0);
    } else if (this.selectedProjectId !== null) {
      requests = requests.filter(r => r.project_id === this.selectedProjectId);
    }
    if (this.selectedObjectId !== null) {
      requests = requests.filter(r => r.object_id === this.selectedObjectId);
    }
    // Панель фильтров (2026-09-04) — все активные (непустые) поля комбинируются
    // по И, независимо от searchQuery/selectedProjectId/selectedObjectId выше.
    if (this.filterDateFrom) {
      const fromMs = new Date(`${this.filterDateFrom}T00:00:00`).getTime();
      requests = requests.filter(r => new Date(r.created_at).getTime() >= fromMs);
    }
    if (this.filterDateTo) {
      const toMs = new Date(`${this.filterDateTo}T23:59:59.999`).getTime();
      requests = requests.filter(r => new Date(r.created_at).getTime() <= toMs);
    }
    if (this.filterMethodId !== null) {
      requests = requests.filter(r => r.method_id === this.filterMethodId);
    }
    if (this.filterStatus === 'active') {
      requests = requests.filter(r => r.status !== 'completed');
    } else if (this.filterStatus === 'completed') {
      requests = requests.filter(r => r.status === 'completed');
    }
    if (this.filterPriority) {
      // Важность у старых заявок может быть пустой — считаем её обычной, так же
      // как priorityRank в request-sort.ts и подпись в priorityLabel.
      requests = requests.filter(r => (r.priority || 'normal') === this.filterPriority);
    }
    const objNameQ = this.filterObjectName.trim().toLowerCase();
    if (objNameQ) requests = requests.filter(r => this.objectName(r.object_id).toLowerCase().includes(objNameQ));
    const idQ = this.filterIdentifier.trim().toLowerCase();
    if (idQ) requests = requests.filter(r =>
      r.customer_number.toLowerCase().includes(idQ) ||
      r.lab_number.toLowerCase().includes(idQ) ||
      r.external_id.toLowerCase().includes(idQ) ||
      String(r.id).includes(idQ));
    const batchQ = this.filterBatch.trim().toLowerCase();
    if (batchQ) requests = requests.filter(r => {
      const obj = this.plugin.requestsDb.getObjects().find(o => o.id === r.object_id);
      const batch = obj?.characteristics?.batch_number;
      return batch !== undefined && String(batch).toLowerCase().includes(batchQ);
    });
    const ownerQ = this.filterOwnerEmail.trim().toLowerCase();
    if (ownerQ) requests = requests.filter(r => r.owner_email.toLowerCase().includes(ownerQ));
    return requests;
  }

  private objectName(objectId: number): string {
    const obj = this.plugin.requestsDb.getObjects().find(o => o.id === objectId);
    return obj ? obj.name : '—';
  }

  private projectName(projectId: number): string {
    if (projectId <= 0) return 'Без проекта';
    const p = this.plugin.requestsDb.getProjects().find(pr => pr.id === projectId);
    return p ? `${p.code}${p.name ? ' — ' + p.name : ''}` : '—';
  }

  /** Спрашивает подтверждение, если смена проекта изменит номер для заказчика
   * (2026-09-21). Возвращает true, если можно сохранять.
   *
   * Номер считается той же формулой, что на сервере (общий buildRequestNumbers),
   * но это только показ: записывает номер сервер. Если посчитать нечем — номера
   * ещё нет (черновик), или метод с лабой не нашлись в кэше — не выдумываем
   * пару «было → стало», а предупреждаем общими словами. */
  private confirmCustomerNumberChange(existing: LabRequest, newProjectId: number): boolean {
    const method = this.plugin.requestsDb.getMethods().find(m => m.id === existing.method_id);
    const lab = this.plugin.requestsDb.getLabs().find(l => l.id === existing.lab_id);

    if (!existing.customer_number || !method || existing.number_seq <= 0) {
      return window.confirm(
        'Смена проекта изменит номер заявки для заказчика — сервер пересоберёт его '
        + 'под новый проект. Прежний номер мог уже уйти заказчику. Продолжить?',
      );
    }

    const next = buildRequestNumbers({
      projectCode: this.projectCode(newProjectId),
      seq: existing.number_seq,
      year: existing.number_year,
      labCode: lab ? lab.code : '',
      methodCode: method.code,
    });
    if (next.customer === existing.customer_number) return true;

    return window.confirm(
      `Номер для заказчика изменится:\n\n${existing.customer_number}\n↓\n${next.customer}\n\n`
      + 'Прежний номер мог уже уйти заказчику. Продолжить?',
    );
  }

  /** Пустой справочник в форме заявки перестаёт молчать (2026-09-21).
   *
   * Жалоба пользователя: выбор проекта и группы «иногда становится недоступен»,
   * помогала только полная перезагрузка Obsidian. Пустой выпадающий список
   * выглядит ровно так — выбирать нечего, а почему, интерфейс не сообщал. Здесь
   * человек видит, что делать, а в консоли остаётся след для разбора: что
   * именно пусто, сколько записей в остальных справочниках (пусто ВСЁ — дело в
   * синхронизации; пусты только проекты — скорее в правах видимости) и когда
   * синхронизация последний раз проходила. */
  private warnIfReferenceEmpty(container: HTMLElement, what: string, count: number): void {
    if (count > 0) return;
    const hint = container.createDiv({ cls: 'tn-req-meta tn-req-mb8' });
    hint.setText(`Справочник ${what} не загружен — нажмите «Синхронизировать». Пока выбирать нечего.`);

    const db = this.plugin.requestsDb;
    const sizes = [
      `проекты ${db.getProjects().length}`,
      `группы ${db.getGroups().length}`,
      `лаборатории ${db.getLabs().length}`,
      `методы ${db.getMethods().length}`,
      `объекты ${db.getObjects().length}`,
    ].join(', ');
    const when = this.lastSyncOkAt ? this.lastSyncOkAt.toLocaleString('ru-RU') : 'в этом сеансе ни разу';
    const why = this.lastSyncError ? `; последний отказ: ${this.lastSyncError}` : '';
    console.warn(`Заявки: справочник «${what}» пуст. В кэше: ${sizes}. Удачная синхронизация: ${when}${why}`);
  }

  /** Группа проекта с наследованием от основного проекта (2026-12-10):
   *  у подпроекта без своей группы — группа ближайшего предка. 0 — публичный. */
  private projectGroupId(projectId: number): number {
    const p = this.plugin.requestsDb.getProjects().find(pr => pr.id === projectId);
    if (!p) return 0;
    return p.effective_group_id ?? p.group_id ?? 0;
  }

  private groupName(groupId: number): string {
    if (groupId <= 0) return 'Без группы';
    const g = this.plugin.requestsDb.getGroups().find(gr => gr.id === groupId);
    return g ? g.name : '—';
  }

  private formatDate(iso: string): string {
    if (!iso) return '—';
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? '—' : d.toLocaleDateString();
  }

  // ---- Карточка заявки ----

  /** Краткий вид результатов метода (read-only) — блоки метода (kind="ui"),
   * отрисованные сервером в HTML (тем же кодом, что и остальные виды
   * документа в ЛИМС) — заявки на испытания раньше вообще не показывали
   * результаты метода. HTML приходит готовым документом (свой <style> с
   * глобальными селекторами напр. body{...}) — вставлять напрямую в живой DOM
   * плагина нельзя (протекло бы на весь Obsidian), берём только <body>. */
  private async renderShortView(container: HTMLElement, requestId: number): Promise<void> {
    try {
      const html = await this.plugin.syncService.getProtocolHTML(requestId);
      const doc = new DOMParser().parseFromString(html, 'text/html');
      if (!doc.body.innerHTML.trim()) return;
      container.createDiv({ cls: 'tn-req-meta tn-req-mb4', text: '📊 Результаты испытания:' });
      // .tn-protocol-html (2026-08-24, sbe-core) — серверный <style> сюда не
      // доходит (см. комментарий выше), зеркалим границы/центрирование таблиц
      // результатов отдельным общим классом.
      container.createDiv({ cls: 'tn-protocol-html' }).innerHTML = doc.body.innerHTML;
    } catch (e: unknown) {
      container.createDiv({ cls: 'tn-req-meta' }).setText(`Ошибка загрузки результатов: ${errorMessage(e)}`);
    }
  }

  private renderRequestDetail(req: LabRequest): void {
    this.clearPendingRerenders();
    const container = this.bodyEl;
    container.empty();

    const backBtn = container.createEl('button', { text: '← Назад', cls: 'tn-btn tn-btn-ghost' });
    backBtn.addEventListener('click', () => this.renderView());

    container.createEl('h3', { text: this.objectName(req.object_id) || req.title });

    const meta = container.createDiv({ cls: 'tn-req-meta tn-req-mb12' });
    // external_id в скобках рядом с номером (2026-08-29, прямой запрос
    // пользователя — быстро сверять заявку с внешним номером в карточке/
    // списках, не заглядывая в отдельную строку). Заменяет прежнюю отдельную
    // строку «Внешний идентификатор» — та же информация, компактнее.
    meta.createDiv({ text: `№ ${this.requestNumber(req)}${req.external_id ? ` (${req.external_id})` : ''}` });
    meta.createDiv({ text: `📁 Проект: ${this.projectName(req.project_id)}` });
    meta.createDiv({ text: `👥 Группа: ${this.groupName(req.group_id)}` });
    meta.createDiv({ text: `🔬 Объект: ${this.objectName(req.object_id)}` });
    if (req.ekn) meta.createDiv({ text: `🔢 ЕКН: ${req.ekn}` });
    const obj = this.plugin.requestsDb.getObjects().find(o => o.id === req.object_id);
    const chars = obj?.characteristics;
    if (chars) {
      if (chars.batch_number !== undefined) meta.createDiv({ text: `📦 Номер партии: ${chars.batch_number}` });
      if (chars.sample_id) meta.createDiv({ text: `🏷 Идентификатор образца: ${chars.sample_id}` });
    }
    meta.createDiv({ text: `⚡ Приоритет: ${this.priorityLabel(req.priority)}` });
    if (req.test_purpose) meta.createDiv({ text: `🎯 Цель испытания: ${this.purposeLabel(req.test_purpose)}` });
    if (req.lab_id > 0) meta.createDiv({ text: `🏢 Лаборатория: ${this.labName(req.lab_id)}` });
    meta.createDiv({ text: `👤 Владелец: ${req.owner_email || '—'}` });
    meta.createDiv({ text: `📅 Создана: ${this.formatDate(req.created_at)}` });
    meta.createDiv({ text: `📅 Обновлена: ${this.formatDate(req.updated_at)}` });
    const statusDiv = meta.createDiv();
    statusDiv.setText(`Статус: ${STATUS_LABELS[req.status] || req.status}`);

    // QR-метка на образец (2026-08-27) — кодирует номер заявки (тем же текстом,
    // что и подпись под ним), не ссылку: Obsidian mobile не имеет доступа к
    // камере, поэтому сканирует внешнее приложение телефона, а номер из него
    // испытатель вставляет вручную в текстовое поле sbe-lims-mobile.
    const qrBlock = container.createDiv({ cls: 'tn-req-qr-block tn-req-mb12' });
    const qrCanvas = qrBlock.createEl('canvas');
    void renderMobileQr(qrCanvas, this.requestNumber(req));
    const qrInfo = qrBlock.createDiv();
    qrInfo.createDiv({ cls: 'tn-req-meta', text: 'QR с номером заявки — для мобильного ввода результатов' });
    const qrPrintBtn = qrInfo.createEl('button', { text: '🖶 Печать этикетки', cls: 'tn-btn tn-btn-ghost tn-req-mt8' });
    qrPrintBtn.addEventListener('click', () => void this.printQrSheet([req]));

    if (req.description) {
      container.createDiv({ cls: 'tn-req-meta tn-req-mb12' }).createDiv({ text: `📝 ${req.description}` });
    }

    // История изменений (2026-08-29, WP8) — смена статуса + создание/правка серий
    // результатов, newest-first, без пагинации (см. спеку). Свёрнуто по умолчанию —
    // список грузится только по клику, не на каждый заход в карточку заявки.
    {
      const historyWrap = container.createDiv({ cls: 'tn-req-mb12' });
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
            historyList.createDiv({ cls: 'tn-req-meta', text: 'Пока пусто' });
            return;
          }
          for (const e of entries) {
            const row = historyList.createDiv({ cls: 'tn-req-meta' });
            row.createSpan({ text: formatEntry(e) });
            if (e.kind !== 'status') {
              const detailsBtn = row.createEl('button', { text: 'подробнее', cls: 'tn-btn tn-btn-ghost' });
              const details = historyList.createDiv({ cls: 'tn-req-meta' });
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

    if (req.method_id > 0) {
      const methodsDiv = container.createDiv({ cls: 'tn-req-mb12' });
      methodsDiv.createDiv({ cls: 'tn-req-meta tn-req-mb4', text: `🔬 Метод испытаний: ${this.methodName(req.method_id)}` });
      const mTable = methodsDiv.createEl('table', { cls: 'tn-table' });
      const mThead = mTable.createEl('thead');
      const mHr = mThead.createEl('tr');
      mHr.createEl('th').setText('Номер заказчику');
      mHr.createEl('th').setText('Номер лаборатории');
      const mTbody = mTable.createEl('tbody');
      const mRow = mTbody.createEl('tr');
      mRow.createEl('td').setText(req.customer_number || '—');
      mRow.createEl('td').setText(req.lab_number || '—');

      const chosenTarget = chars?.target_indicators?.[String(req.method_id)];
      if (chosenTarget) {
        const indDiv = methodsDiv.createDiv({ cls: 'tn-req-meta tn-req-mt8' });
        indDiv.setText(`🎯 Целевой показатель: ${chosenTarget}`);
      }

      // Короткий вид результатов (read-only) — тот же группированный вид, что
      // видит лаборатория в ЛИМС (2026-08-22); раньше заявки вообще не
      // показывали результаты метода. renderRequestDetail синхронный —
      // подгружаем отдельно, не блокируя остальной рендер карточки.
      const shortViewDiv = methodsDiv.createDiv({ cls: 'tn-req-mt8' });
      void this.renderShortView(shortViewDiv, req.id);

      // Скачивание протокола (Word) и таблицы всех данных (Excel) прямо со
      // страницы заявок (2026-08-24, по прямому запросу пользователя — раньше
      // Word был доступен только в ЛИМС, Excel не было вообще нигде).
      // С 2026-10-19 кнопка «Скачать протокол» отдаёт ИИ-отчёт на бланке —
      // тот же документ, что кнопка «📄 ИИ-отчёт» в ЛИМС (протокол + ИИ-разделы
      // по инструкции метода + приложение со статистикой по аналогам).
      // Доступна ВСЕМ, кому видна заявка, включая заказчика: серверный
      // GET .../report.docx гейтится requireLabRead (владелец заявки/участник
      // группы проходят), а не editor-ролью — заказчик должен получать отчёт
      // так же, как получает его письмом. Excel-выгрузка остаётся editor+.
      const exportRow = methodsDiv.createDiv({ cls: 'tn-req-flex tn-req-mt8' });
      const wordBtn = exportRow.createEl('button', { text: '📄 Скачать протокол (Word)', cls: 'tn-btn tn-btn-ghost' });
      wordBtn.addEventListener('click', async () => {
        wordBtn.setAttr('disabled', 'true');
        new Notice('Формирую отчёт…');
        try {
          const docxBase64 = await this.plugin.syncService.getReport(req.id);
          downloadBase64File(docxBase64, `report_${this.requestNumber(req).replace(/\//g, '-')}.docx`,
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
        } catch (e: unknown) {
          new Notice(`Ошибка скачивания: ${errorMessage(e)}`);
        } finally {
          wordBtn.removeAttribute('disabled');
        }
      });
      if (this.canEdit) {
        const excelBtn = exportRow.createEl('button', { text: '📊 Скачать таблицу (Excel)', cls: 'tn-btn tn-btn-ghost' });
        excelBtn.addEventListener('click', async () => {
          excelBtn.setAttr('disabled', 'true');
          try {
            const xlsxBase64 = await this.plugin.syncService.getExportXlsx(req.id);
            downloadBase64File(xlsxBase64, `data_${this.requestNumber(req).replace(/\//g, '-')}.xlsx`,
              'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
          } catch (e: unknown) {
            new Notice(`Ошибка скачивания: ${errorMessage(e)}`);
          } finally {
            excelBtn.removeAttribute('disabled');
          }
        });
      }
    }

    if (req.files && req.files.length > 0) {
      const filesDiv = container.createDiv({ cls: 'tn-req-mb12' });
      filesDiv.createDiv({ cls: 'tn-req-meta', text: `Файлы (${req.files.length}):` });
      for (const f of req.files) {
        const row = filesDiv.createEl('div', { cls: 'tn-req-meta' });
        const link = row.createEl('a', { attr: { href: '#' } });
        link.setText(`📎 ${f.file_name}`);
        link.addEventListener('click', (ev) => {
          ev.preventDefault();
          void this.downloadAndOpen(f.file_key, f.file_name);
        });
      }
    }

    if (this.canEdit) {
      const fileLabel = container.createEl('label', { text: 'Прикрепить файл', cls: 'tn-req-label' });
      fileLabel.addClass('tn-req-mb8');
      const fileInput = container.createEl('input', { attr: { type: 'file' }, cls: 'tn-req-mb8' });
      fileInput.addEventListener('change', async () => {
        const file = fileInput.files?.[0];
        if (!file) return;
        try {
          const buf = await file.arrayBuffer();
          const res = await this.plugin.syncService.uploadFile(buf, file.name, req.id);
          req.files.push({ file_key: res.file_key, file_name: res.file_name, file_size: res.file_size, file_url: res.file_url });
          req.sync_status = 'local';
          req.updated_at = new Date().toISOString();
          await this.plugin.requestsDb.save();
          new Notice('Файл загружен');
          this.renderRequestDetail(req);
        } catch (e: unknown) {
          new Notice(`Ошибка загрузки файла: ${errorMessage(e)}`);
        }
      });
    }

    // ---- Скачивание и открытие файлов заявки ----
    // Бакет sbe-doc приватный — прямой file_url недоступен из браузера/Electron
    // (ошибка доступа к S3); файл скачивается через JWT-проксирующий эндпоинт
    // сервиса, сохраняется в вольт и открывается оттуда (как в sbe-documents).

    const btnRow = container.createDiv({ cls: 'tn-req-header tn-req-mt12' });

    if (this.canEdit) {
      const statusSelect = btnRow.createEl('select', { cls: 'tn-req-select tn-req-status-select' });
      statusSelect.createEl('option', { value: 'new', text: '🟢 Новая' });
      statusSelect.createEl('option', { value: 'received', text: '🔵 Принята' });
      statusSelect.createEl('option', { value: 'processing', text: '🟡 В работе' });
      statusSelect.createEl('option', { value: 'completed', text: '✅ Завершена' });
      statusSelect.value = req.status;
      statusSelect.addEventListener('change', async () => {
        try {
          await this.plugin.syncService.setRequestStatus(req.id, statusSelect.value);
          req.status = statusSelect.value;
          await this.plugin.requestsDb.save();
          new Notice('Статус обновлён');
          this.renderRequestDetail(req);
        } catch (e: unknown) {
          new Notice(`Ошибка: ${errorMessage(e)}`);
          statusSelect.value = req.status;
        }
      });

      const editBtn = btnRow.createEl('button', { text: '✏️ Редактировать', cls: 'tn-btn tn-btn-ghost' });
      editBtn.addEventListener('click', () => this.showEditForm(req));
    }
  }

  private methodName(methodId: number): string {
    if (!methodId || methodId <= 0) return '—';
    const m = this.plugin.requestsDb.getMethods().find(md => md.id === methodId);
    return m ? `${m.code}${m.name ? ' — ' + m.name : ''}` : `#${methodId}`;
  }

  /** Номер заявки для отображения. У черновика-под-заявки (number_seq = 0,
   * есть parent_id) показывается номер родителя, чей NNN она разделит. */
  /** Полный номер заявки (2026-08-24, по прямому запросу пользователя — везде
   * должен фигурировать полный номер, "с кодом проекта, лаборатории, метода",
   * не сокращённый вид) — `customer_number` ({projectCode}-{NNN}/{yyyy}-
   * {labCode}-{methodCode}), единственная форма со всеми тремя кодами. У
   * черновика-под-заявки (`object_id`/`id` создания методом «добавить методы»)
   * своего номера ещё нет — показывается номер родителя, пока сервер не
   * присвоит номер этой под-заявке. Короткий seq/year — только fallback для
   * ещё не синхронизированной с сервером заявки. */
  private requestNumber(req: LabRequest): string {
    if (req.customer_number) return req.customer_number;
    if (req.number_seq > 0) return `${req.number_seq}/${req.number_year}`;
    if (req.parent_id) {
      const parent = this.plugin.requestsDb.getById(req.parent_id);
      if (parent) {
        if (parent.customer_number) return parent.customer_number;
        if (parent.number_seq > 0) return `${parent.number_seq}/${parent.number_year}`;
      }
    }
    return '—';
  }

  /** Печатный лист QR-меток для одной или нескольких заявок (2026-08-27) —
   * заказчик клеит распечатанные метки на образцы; QR кодирует ПРОСТОЙ НОМЕР
   * заявки (тем же текстом, что подпись под ним), не ссылку — Obsidian mobile
   * не имеет доступа к камере, поэтому сканирует внешнее приложение телефона,
   * а номер из него испытатель вставляет вручную в sbe-lims-mobile.
   *
   * Печать делается через отдельный HTML-файл, открытый системным браузером
   * (тот же паттерн, что downloadAndOpen/openLocalFile — shell.openPath), а НЕ
   * через window.print() поверх DOM самого Obsidian: первая версия (скрытый
   * узел + @media print прямо в окне Obsidian) на практике печатала пустой
   * документ — судя по всему, у Obsidian есть собственная print-логика/CSS для
   * экспорта заметок, которая перехватывает печать раньше наших правил.
   * Отдельная HTML-страница в системном браузере от этого не зависит. */
  private async printQrSheet(requests: LabRequest[]): Promise<void> {
    if (requests.length === 0) return;
    const labels: string[] = [];
    for (const r of requests) {
      const number = this.requestNumber(r);
      const dataUrl = await mobileQrDataUrl(number);
      const numberHtml = escapeHtml(number);
      const title = escapeHtml(this.objectName(r.object_id) || r.title);
      labels.push(
        `<div class="label"><img src="${dataUrl}" alt="QR"><div class="number">${numberHtml}</div>` +
        `<div class="title">${title}</div></div>`,
      );
    }
    const html = `<!DOCTYPE html>
<html lang="ru"><head><meta charset="utf-8"><title>QR-метки заявок</title>
<style>
  body { font-family: sans-serif; margin: 12px; }
  .sheet { display: grid; grid-template-columns: repeat(3, 1fr); gap: 16px; }
  .label { display: flex; flex-direction: column; align-items: center; text-align: center;
    border: 1px dashed #999; border-radius: 8px; padding: 8px; break-inside: avoid; }
  .label img { width: 160px; height: 160px; }
  .number { font-weight: 600; margin-top: 4px; }
  .title { font-size: 11px; color: #444; }
</style></head>
<body>
<div class="sheet">${labels.join('')}</div>
<script>window.onload = () => window.print();</script>
</body></html>`;
    await this.openPrintableHtml(html, 'qr-sheet');
  }

  /** Пишет HTML в yourbase/ и открывает системным браузером (shell.openPath) —
   * НЕ через Obsidian-встроенный просмотрщик (тот сидит в том же окне/DOM, что
   * и сам Obsidian, с тем же риском перехвата печати). */
  private async openPrintableHtml(html: string, baseName: string): Promise<void> {
    try {
      const dir = 'yourbase/sbe_requests/print';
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

  private projectCode(projectId: number): string {
    if (projectId <= 0) return '0';
    const p = this.plugin.requestsDb.getProjects().find(pr => pr.id === projectId);
    return p ? p.code : '0';
  }

  /** Превью номеров под-заявки (как сервер buildNumbers): тот же NNN, что у родителя,
   * но код нового метода. Нужно, чтобы в таблице черновик сразу показывал номера. */
  private buildDraftNumbers(req: LabRequest): { customer: string; lab: string } | null {
    if (!req.parent_id) return null;
    const parent = this.plugin.requestsDb.getById(req.parent_id);
    if (!parent || parent.number_seq <= 0) return null;
    const m = this.plugin.requestsDb.getMethods().find(md => md.id === req.method_id);
    if (!m) return null;
    const l = this.plugin.requestsDb.getLabs().find(lb => lb.id === req.lab_id);
    return buildRequestNumbers({
      projectCode: this.projectCode(req.project_id),
      seq: parent.number_seq,
      year: parent.number_year,
      labCode: l ? l.code : '',
      methodCode: m.code,
    });
  }

  // ---- Скачивание и открытие файлов ----

  /** Скачивает файл из S3 через сервис, сохраняет в хранилище вольта и открывает. */
  private async downloadAndOpen(fileKey: string, fileName: string): Promise<void> {
    try {
      const data = await this.plugin.syncService.downloadFile(fileKey);
      const dir = 'yourbase/sbe_requests/files';
      const adapter = this.app.vault.adapter;
      if (!(await adapter.exists(dir))) {
        await adapter.mkdir(dir);
      }
      const safeName = this.sanitizeFileName(fileName);
      const path = `${dir}/${safeName}`;
      await adapter.writeBinary(path, data);
      new Notice(`Файл «${safeName}» скачан в хранилище`);
      await this.openLocalFile(path, fileName);
    } catch (e: unknown) {
      new Notice(`Ошибка скачивания файла: ${errorMessage(e)}`);
    }
  }

  /** Открывает локальный файл: Obsidian (встроенные типы) или системное приложение. */
  private async openLocalFile(path: string, fileName: string): Promise<void> {
    const ext = (fileName.split('.').pop() || '').toLowerCase();
    if (OBSIDIAN_VIEWABLE.has(ext)) {
      await this.app.workspace.openLinkText(path, '');
      return;
    }
    try {
      const adapter = this.app.vault.adapter;
      if (!(adapter instanceof FileSystemAdapter)) {
        new Notice(`Файл сохранён: ${path}`);
        return;
      }
      const fullPath = adapter.getFullPath(path);
      const { shell } = require('electron');
      const err = await shell.openPath(fullPath);
      if (err) {
        new Notice(`Не удалось открыть системным приложением: ${err}`);
      }
    } catch (e: unknown) {
      new Notice(`Файл сохранён: ${path} (${errorMessage(e)})`);
    }
  }

  private sanitizeFileName(name: string): string {
    const cleaned = (name || 'file').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
    return cleaned || 'file';
  }

  /** Подписи важности — один набор на плагины, ЛИМС и портал (2026-09-21,
   * решение пользователя). Пояснение про остановку других заявок живёт только
   * в форме, где важность ВЫБИРАЮТ; здесь важность показывается в строке с
   * другими полями, и длинная скобка их разносит. */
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

  private labName(labId: number): string {
    const l = this.plugin.requestsDb.getLabs().find(lb => lb.id === labId);
    return l ? `${l.code}${l.name ? ' — ' + l.name : ''}` : `#${labId}`;
  }


  // ---- Форма создания/редактирования заявки ----

  private showCreateForm(): void {
    this.showRequestForm(null);
  }

  private showEditForm(req: LabRequest): void {
    this.showRequestForm(req);
  }

  private showRequestForm(existing: LabRequest | null): void {
    this.clearPendingRerenders();
    const container = this.bodyEl;
    container.empty();

    const backBtn = container.createEl('button', { text: '← Назад', cls: 'tn-btn tn-btn-ghost' });
    backBtn.addEventListener('click', () => existing ? this.renderRequestDetail(existing) : this.renderView());

    container.createEl('h3', { text: existing ? `✏️ Редактировать: ${this.objectName(existing.object_id) || existing.title}` : '✉️ Новая заявка' });

    const descLabel = container.createEl('label', { text: 'Описание', cls: 'tn-req-label' });
    const descInput = container.createEl('textarea', { cls: 'tn-req-textarea' });
    if (existing) descInput.value = existing.description;

    // Приоритет
    const priorityLabel = container.createEl('label', { text: 'Приоритет', cls: 'tn-req-label' });
    const prioritySelect = container.createEl('select', { cls: 'tn-req-select' });
    prioritySelect.createEl('option', { value: 'normal', text: 'Обычный' });
    prioritySelect.createEl('option', { value: 'critical', text: 'Критический' });
    prioritySelect.createEl('option', { value: 'blocker', text: 'Блокирующий (остановить исполнение других заявок)' });
    prioritySelect.value = existing ? existing.priority : 'normal';

    // Цель испытания
    const purposeLabel = container.createEl('label', { text: 'Цель испытания', cls: 'tn-req-label' });
    const purposeSelect = container.createEl('select', { cls: 'tn-req-select' });
    purposeSelect.createEl('option', { value: 'quality_control', text: 'Текущий контроль' });
    purposeSelect.createEl('option', { value: 'rnd', text: 'НИОКР' });
    purposeSelect.createEl('option', { value: 'certification', text: 'Сертификация' });
    purposeSelect.createEl('option', { value: 'declaration', text: 'Декларирование' });
    purposeSelect.value = existing && existing.test_purpose ? existing.test_purpose : 'quality_control';

    // Объект исследования: ЕКН или экспериментальный образец
    const objectSection = container.createDiv({ cls: 'tn-req-object-section' });
    objectSection.createEl('h4', { text: '🔬 Объект исследования' });

    const eknLabel = objectSection.createEl('label', { text: 'ЕКН (серийная продукция)', cls: 'tn-req-label' });
    const eknInput = objectSection.createEl('input', { attr: { type: 'text', placeholder: 'Номер ЕКН (например, 068863). Оставьте пустым для экспериментального образца.' }, cls: 'tn-req-input' });
    const eknHints = objectSection.createDiv({ cls: 'tn-req-ekn-hints' });
    // Статус поиска по полному номеру: "найдено в справочнике" или "неизвестный
    // продукт" — общий элемент и для подсказок, и для точного 6-значного лукапа.
    const eknSnapshot = objectSection.createDiv({ cls: 'tn-req-ekn-snapshot tn-req-meta tn-req-mb8' });

    const batchLabel = objectSection.createEl('label', { text: 'Номер партии (обязателен при ЕКН)', cls: 'tn-req-label' });
    const batchInput = objectSection.createEl('input', { attr: { type: 'number', min: '0', step: '1' }, cls: 'tn-req-input tn-req-mb8' });

    const expLabel = objectSection.createEl('label', { text: 'Экспериментальный образец (без ЕКН)', cls: 'tn-req-label tn-req-mb4' });
    const expDiv = objectSection.createDiv();
    const expNameLabel = expDiv.createEl('label', { text: 'Название материала', cls: 'tn-req-label' });
    const expNameInput = expDiv.createEl('input', { attr: { type: 'text' }, cls: 'tn-req-input' });
    const expTypeLabel = expDiv.createEl('label', { text: 'Тип объекта', cls: 'tn-req-label' });
    const expTypeSelect = expDiv.createEl('select', { cls: 'tn-req-select' });
    expTypeSelect.createEl('option', { value: 'series', text: 'Серийный выпуск' });
    expTypeSelect.createEl('option', { value: 'experimental', text: 'Экспериментальный продукт' });
    const expThickLabel = expDiv.createEl('label', { text: 'Толщина образца, мм', cls: 'tn-req-label' });
    const expThickInput = expDiv.createEl('input', { attr: { type: 'text' }, cls: 'tn-req-input' });
    const expIdLabel = expDiv.createEl('label', { text: 'Идентификатор образца', cls: 'tn-req-label' });
    const expIdInput = expDiv.createEl('input', { attr: { type: 'text' }, cls: 'tn-req-input' });

    // Объект из существующей заявки
    const existingObj = existing ? this.plugin.requestsDb.getObjects().find(o => o.id === existing.object_id) : null;
    const existingChars = existingObj?.characteristics || {};

    // Целевой показатель по методу (methodId -> значение) — заменяет старое
    // свободное поле (2026-08-21), см. updateIndicators. Предзаполняем из уже
    // сохранённых характеристик объекта, если заявка редактируется.
    // refreshIndicators переопределяется ниже, после того как methodsDiv/
    // addDiv/indicatorsDiv созданы — объявлена заранее, чтобы её мог вызывать
    // eknInput 'input' listener (объявлен раньше по тексту функции, но
    // выполняется только по событию, то есть уже после переопределения).
    let refreshIndicators: () => void = () => {};
    const selectedTargets = new Map<number, string>();
    if (existingChars.target_indicators) {
      for (const [k, v] of Object.entries(existingChars.target_indicators)) {
        if (v) selectedTargets.set(Number(k), v);
      }
    }
    // Снимок ЕКН (в т.ч. fire_groups для предзаполнения целевого показателя) —
    // из уже сохранённых характеристик при редактировании, иначе появится
    // после ввода/поиска номера (см. eknInput 'input' listener ниже).
    let lastEknSnapshot: ObjectCharacteristics['ekn_snapshot'] | null = existingChars.ekn_snapshot || null;

    // Наполнение из существующей заявки. «Название материала»/«Толщина» —
    // общие поля для ЕКН и экспериментального образца (2026-08-21: раньше при
    // ЕКН было отдельное продублированное поле названия, которое пропадало
    // вместе с остальным блоком при вводе ЕКН — теперь общий expDiv не
    // скрывается целиком, меняются только подписи/видимость «Идентификатора
    // образца» и номера партии).
    const existingIsEkn = !!existingChars.ekn || !!existing?.ekn;
    if (existingIsEkn) {
      eknInput.value = existing?.ekn || existingChars.ekn || '';
      if (existingChars.batch_number !== undefined) batchInput.value = String(existingChars.batch_number);
      if (existingObj) expNameInput.value = existingObj.name;
      if (existingChars.thickness_mm) expThickInput.value = existingChars.thickness_mm;
      expTypeSelect.value = 'series';
      expLabel.hide();
      expIdLabel.hide();
      expIdInput.hide();
      batchLabel.show();
      batchInput.show();
      const snap = existingChars.ekn_snapshot;
      if (snap && snap.name) {
        eknSnapshot.setText(`📄 Найдено в справочнике: ${snap.name}${snap.thickness ? ' · ' + snap.thickness : ''}${snap.sto_number ? ' · ' + snap.sto_number : ''}`);
      } else {
        // Отсутствие сохранённого снимка — НЕ значит, что продукта нет в
        // справочнике: у заявок, пришедших через email-импорт, снимок никогда
        // не записывался (импорт не обращался к sbe-ekn). Раньше здесь сразу
        // показывалось «неизвестный продукт», хотя ЕКН у самого продукта был
        // валиден — пользователь должен был вручную удалить и заново ввести
        // цифру в поле, чтобы триггернуть поиск (2026-08-22, обнаружено при
        // редактировании импортированной заявки). Пробуем разрешить свежим
        // лукапом, прежде чем объявлять продукт неизвестным.
        const eknToLookup = eknInput.value.trim();
        if (/^\d{6}$/.test(eknToLookup)) {
          eknSnapshot.setText('🔍 Проверяю справочник…');
          void this.lookupEknExact(eknToLookup, expNameInput, expThickInput, eknSnapshot).then((freshSnap) => {
            if (freshSnap) { lastEknSnapshot = freshSnap; refreshIndicators(); }
          });
        } else {
          eknSnapshot.setText('⚠️ Неизвестный продукт, введите название');
        }
      }
    } else {
      if (existingObj) expNameInput.value = existingObj.name;
      expTypeSelect.value = existingChars.sample_type || 'experimental';
      if (existingChars.thickness_mm) expThickInput.value = existingChars.thickness_mm;
      if (existingChars.sample_id) expIdInput.value = existingChars.sample_id;
      batchLabel.hide();
      batchInput.hide();
    }

    // Поиск ЕКН через sbe-ekn: подсказки по частичному совпадению + точный
    // лукап при полном 6-значном номере — автозаполнение названия/толщины,
    // либо «Неизвестный продукт» и самостоятельный ввод (2026-08-21).
    let eknTimer: number | null = null;
    eknInput.addEventListener('input', () => {
      const q = eknInput.value.trim();
      eknHints.empty();
      eknSnapshot.setText('');
      lastEknSnapshot = null;
      refreshIndicators();
      if (q) {
        // Название материала/толщина/целевой показатель остаются на месте —
        // пропадает только надпись «Экспериментальный образец (без ЕКН)» и
        // «Идентификатор образца» (не применим к серийной продукции); тип
        // объекта переключается на серийный автоматически.
        expLabel.hide();
        expIdLabel.hide();
        expIdInput.hide();
        batchLabel.show();
        batchInput.show();
        expTypeSelect.value = 'series';
      } else {
        expLabel.show();
        expIdLabel.show();
        expIdInput.show();
        batchLabel.hide();
        batchInput.hide();
        expTypeSelect.value = 'experimental';
      }
      if (eknTimer) window.clearTimeout(eknTimer);
      eknTimer = window.setTimeout(() => {
        if (!q) return;
        void this.searchEkn(q, eknHints, (product) => {
          eknInput.value = product.ekn;
          eknHints.empty();
          expNameInput.value = product.name;
          if (product.thickness) expThickInput.value = product.thickness;
          eknSnapshot.setText(`📄 Найдено в справочнике: ${product.name}${product.thickness ? ' · ' + product.thickness : ''}${product.sto_number ? ' · ' + product.sto_number : ''}`);
          lastEknSnapshot = { name: product.name, thickness: product.thickness, sto_number: product.sto_number, sto_name: product.sto_name };
          refreshIndicators();
          new Notice(`ЕКН ${product.ekn}: данные материала загружены из справочника`);
          // Точный лукап поверх подсказки — добавляет fire_groups (нет в
          // элементе подсказки search()) для предзаполнения целевого показателя.
          void this.lookupEknExact(product.ekn, expNameInput, expThickInput, eknSnapshot).then((snap) => {
            if (snap) { lastEknSnapshot = snap; refreshIndicators(); }
          });
        });
        if (/^\d{6}$/.test(q)) {
          void this.lookupEknExact(q, expNameInput, expThickInput, eknSnapshot).then((snap) => {
            lastEknSnapshot = snap;
            refreshIndicators();
          });
        }
      }, 400);
    });

    // Проект
    const projectLabel = container.createEl('label', { text: 'Проект', cls: 'tn-req-label' });
    const projectSelect = container.createEl('select', { cls: 'tn-req-select' });
    const projectList = this.plugin.requestsDb.getProjects();
    projectSelect.createEl('option', { value: '0', text: '— Без проекта —' });
    for (const p of projectList) {
      projectSelect.createEl('option', { value: String(p.id), text: `${p.code}${p.name ? ' — ' + p.name : ''}` });
    }
    if (existing) projectSelect.value = String(existing.project_id);
    else if (this.selectedProjectId !== null && this.selectedProjectId > 0) projectSelect.value = String(this.selectedProjectId);
    this.warnIfReferenceEmpty(container, 'проектов', projectList.length);

    // Группа
    const groupLabel = container.createEl('label', { text: 'Группа (видимость)', cls: 'tn-req-label' });
    const groupSelect = container.createEl('select', { cls: 'tn-req-select' });
    groupSelect.createEl('option', { value: '0', text: '— Без группы —' });
    const groupList = this.plugin.requestsDb.getGroups();
    for (const g of groupList) {
      groupSelect.createEl('option', { value: String(g.id), text: g.name });
    }
    this.warnIfReferenceEmpty(container, 'групп', groupList.length);
    if (existing) groupSelect.value = String(existing.group_id);
    else {
      // Новая заявка: подставляем группу выбранного проекта, если она задана.
      const autoGroupId = this.projectGroupId(Number(projectSelect.value));
      if (autoGroupId > 0) groupSelect.value = String(autoGroupId);
      projectSelect.addEventListener('change', () => {
        const gid = this.projectGroupId(Number(projectSelect.value));
        if (gid > 0) groupSelect.value = String(gid);
      });
    }

    // Методы (чекбоксы, сгруппированы по лабораториям)
    const methodsLabel = container.createEl('label', { text: existing ? 'Метод испытаний (текущий)' : 'Методы испытаний', cls: 'tn-req-label' });
    // Чекбоксы по паре (метод, лаба) — метод может принадлежать нескольким лабам
    // (2026-08-19, method_labs), заявка обязана зафиксировать ОДНУ конкретную:
    // значение чекбокса "methodId:labId", метод показывается под каждой своей лабой.
    const methodsDiv = container.createDiv({ cls: 'tn-req-methods tn-req-mb12' });
    const methods = this.plugin.requestsDb.getMethods();
    const labs = this.plugin.requestsDb.getLabs();
    const labById = new Map(labs.map(l => [l.id, l]));
    const methodsByLab = new Map<number, typeof methods>();
    for (const m of methods) {
      for (const labId of m.lab_ids) {
        const list = methodsByLab.get(labId) || [];
        list.push(m);
        methodsByLab.set(labId, list);
      }
    }
    const selectedKey = existing ? `${existing.method_id}:${existing.lab_id}` : '';
    // Добавление методов доступно только к заявке в статусе «Новая» с присвоенным номером.
    const canAdd = !!(existing && existing.status === 'new' && existing.number_seq > 0);
    const usedMethodIds = new Set<number>();
    if (existing && existing.number_seq > 0) {
      for (const r of this.plugin.requestsDb.getAll()) {
        if (r.number_seq === existing.number_seq && r.number_year === existing.number_year && r.method_id > 0) {
          usedMethodIds.add(r.method_id);
        }
      }
    }
    for (const [labId, list] of methodsByLab) {
      const lab = labById.get(labId);
      const labDiv = methodsDiv.createDiv({ cls: 'tn-req-meta tn-req-mb4' });
      labDiv.setText(`🏢 ${lab ? `${lab.code} — ${lab.name}` : `Лаборатория #${labId}`}`);
      for (const m of list) {
        const key = `${m.id}:${labId}`;
        const wrapper = methodsDiv.createEl('label', { cls: 'tn-req-filter-label' });
        const cb = wrapper.createEl('input', { attr: { type: 'checkbox', value: key }, cls: 'tn-req-cb' });
        cb.checked = selectedKey === key;
        if (existing) {
          // Метод+лаба заявки фиксированы: 1 заявка = 1 метод (меняется только созданием новой заявки).
          cb.disabled = true;
        }
        cb.addEventListener('change', () => refreshIndicators());
        wrapper.createEl('span').setText(` ${m.code} — ${m.name}`);
      }
    }

    // Добавление методов к существующей заявке: каждая добавленная под-заявка
    // получает тот же номер (NNN), но новый метод (сервер переиспользует NNN).
    const addLabel = container.createEl('label', { text: '➕ Добавить методы (создаст под-заявки с тем же номером)', cls: 'tn-req-label' });
    const addDiv = container.createDiv({ cls: 'tn-req-methods tn-req-mb12' });
    if (canAdd) {
      let addableCount = 0;
      for (const [labId, list] of methodsByLab) {
        const addable = list.filter(m => !usedMethodIds.has(m.id));
        if (addable.length === 0) continue;
        addableCount += addable.length;
        const lab = labById.get(labId);
        const labDiv = addDiv.createDiv({ cls: 'tn-req-meta tn-req-mb4' });
        labDiv.setText(`🏢 ${lab ? `${lab.code} — ${lab.name}` : `Лаборатория #${labId}`}`);
        for (const m of addable) {
          const wrapper = addDiv.createEl('label', { cls: 'tn-req-filter-label' });
          const cb = wrapper.createEl('input', { attr: { type: 'checkbox', value: `${m.id}:${labId}` }, cls: 'tn-req-cb' });
          cb.addEventListener('change', () => refreshIndicators());
          wrapper.createEl('span').setText(` ${m.code} — ${m.name}`);
        }
      }
      if (addableCount === 0) {
        addDiv.createDiv({ cls: 'tn-req-meta' }).setText('Все методы уже добавлены к этой заявке');
      }
    } else {
      addLabel.hide();
      addDiv.hide();
    }

    // Целевой показатель — по одному значению на каждый выбранный метод
    // (2026-08-21: раньше «Определяемые показатели» были информационным
    // списком без действия; теперь обязательный одиночный выбор, предзаполнен
    // из ЕКН, если распознан — см. updateIndicators).
    const indicatorsLabel = container.createEl('label', { text: 'Целевой показатель', cls: 'tn-req-label' });
    const indicatorsDiv = container.createDiv({ cls: 'tn-req-methods tn-req-mb12' });
    refreshIndicators = () => this.updateIndicators(methodsDiv, addDiv, indicatorsDiv, lastEknSnapshot, selectedTargets);
    refreshIndicators();

    const btnRow = container.createDiv({ cls: 'tn-req-header tn-req-mt12' });
    const saveBtn = btnRow.createEl('button', { text: '💾 Сохранить', cls: 'tn-btn tn-btn-primary' });
    const cancelBtn = btnRow.createEl('button', { text: 'Отмена', cls: 'tn-btn tn-btn-ghost' });
    cancelBtn.addEventListener('click', () => existing ? this.renderRequestDetail(existing) : this.renderView());

    saveBtn.addEventListener('click', async () => {
      const ekn = eknInput.value.trim();
      const isEknMode = !!ekn;

      // Методы и целевые показатели проверяем ДО создания объекта/сохранения
      // в справочнике ЕКН — иначе при недостающем целевом показателе останется
      // висящий объект/карточка без заявки (2026-08-21).
      const methodLabPairs = Array.from(methodsDiv.querySelectorAll<HTMLInputElement>('input[type="checkbox"]:checked'))
        .map(cb => cb.value.split(':').map(Number) as [number, number])
        .filter(([mid, lid]) => mid > 0 && lid > 0);
      if (methodLabPairs.length === 0) { new Notice('Выберите хотя бы один метод'); return; }
      const addedPairs = Array.from(addDiv.querySelectorAll<HTMLInputElement>('input[type="checkbox"]:checked'))
        .map(cb => cb.value.split(':').map(Number) as [number, number])
        .filter(([mid, lid]) => mid > 0 && lid > 0);

      const allSelectedMethodIds = Array.from(new Set([...methodLabPairs, ...addedPairs].map(([mid]) => mid)));
      for (const mid of allSelectedMethodIds) {
        const m = this.plugin.requestsDb.getMethods().find(md => md.id === mid);
        if (m && Array.isArray(m.determinable_indicators) && m.determinable_indicators.length > 0 && !selectedTargets.has(mid)) {
          new Notice(`Выберите целевой показатель для метода «${m.code}»`);
          return;
        }
      }

      // Собираем характеристики объекта исследования
      let objectId = 0;
      let objectName = '';
      // saveObject — обновляет уже привязанный объект (existingObj) вместо
      // создания нового (2026-08-24, по прямому запросу пользователя: "проверь
      // и исправь чтобы у нас не плодились сироты"). Раньше редактирование
      // заявки с уже привязанным объектом ВСЕГДА вызывало createObject —
      // каждое изменение материала/толщины/целевого показателя заводило новый
      // объект, а старый оставался ни к чему не привязанным навсегда (найдено
      // на живом кейсе: целевой показатель осел в новом объекте, заявка
      // осталась смотреть на старый — классификация не находила показатель).
      const saveObject = async (name: string, characteristics: Record<string, unknown>): Promise<number> => {
        const now = new Date().toISOString();
        if (existingObj) {
          await this.plugin.syncService.updateObject(existingObj.id, { name, characteristics });
          this.plugin.requestsDb.addObject({
            ...existingObj, name, characteristics: characteristics as ObjectCharacteristics, updated_at: now,
          });
          return existingObj.id;
        }
        const id = await this.plugin.syncService.createObject(name, '', characteristics);
        if (id > 0) {
          this.plugin.requestsDb.addObject({
            id, name, description: '', characteristics: characteristics as ObjectCharacteristics,
            created_at: now, updated_at: now,
          } as LabObject);
        }
        return id;
      };
      if (isEknMode) {
        const batchStr = batchInput.value.trim();
        if (!batchStr || !/^\d+$/.test(batchStr)) {
          new Notice('Введите номер партии (целое число) — обязателен при ЕКН');
          return;
        }
        const materialName = expNameInput.value.trim();
        if (!materialName) { new Notice('Введите название материала'); return; }
        if (!lastEknSnapshot) {
          // Продукт не найден в справочнике при вводе — заказчик указал данные
          // сам; сохраняем их в справочнике ЕКН для последующих заявок с этим
          // же номером (см. sync.service.saveManualEknProduct).
          if (!expThickInput.value.trim()) { new Notice('Укажите толщину образца'); return; }
          await this.plugin.syncService.saveManualEknProduct(ekn, materialName, expThickInput.value.trim());
        }
        objectName = materialName;
        const characteristics: Record<string, unknown> = {
          ekn,
          batch_number: Number(batchStr),
          sample_type: 'series',
        };
        if (lastEknSnapshot) characteristics.ekn_snapshot = lastEknSnapshot;
        if (expThickInput.value.trim()) characteristics.thickness_mm = expThickInput.value.trim();
        if (selectedTargets.size > 0) characteristics.target_indicators = Object.fromEntries(selectedTargets);
        objectId = await saveObject(objectName, characteristics);
      } else {
        const expName = expNameInput.value.trim();
        if (!expName) { new Notice('Введите название материала (или укажите ЕКН)'); return; }
        const sampleId = expIdInput.value.trim();
        if (!sampleId) { new Notice('Введите идентификатор образца'); return; }
        objectName = expName;
        const characteristics: Record<string, unknown> = {
          sample_id: sampleId,
          sample_type: expTypeSelect.value,
        };
        if (expThickInput.value.trim()) characteristics.thickness_mm = expThickInput.value.trim();
        if (selectedTargets.size > 0) characteristics.target_indicators = Object.fromEntries(selectedTargets);
        objectId = await saveObject(objectName, characteristics);
      }
      if (objectId <= 0) { new Notice('Не удалось создать объект исследования'); return; }

      const priority = prioritySelect.value || 'normal';
      const testPurpose = purposeSelect.value || '';

      // Смена проекта у существующей заявки меняет её номер для заказчика: код
      // проекта — первая часть номера (см. buildNumbers на сервере). Номер мог
      // уже уйти заказчику, поэтому спрашиваем, а не пересчитываем молча
      // (2026-09-21, решение пользователя). Пересобирает номер сервер —
      // rebuildCustomerNumber; здесь только предпросмотр той же формулой.
      if (existing && Number(projectSelect.value) !== existing.project_id
        && !this.confirmCustomerNumberChange(existing, Number(projectSelect.value))) {
        return;
      }

      saveBtn.setText('⏳');
      saveBtn.setAttr('disabled', 'true');
      cancelBtn.setAttr('disabled', 'true');

      try {
        const now = new Date().toISOString();
        if (existing) {
          existing.title = objectName;
          existing.description = descInput.value.trim();
          existing.object_id = objectId;
          existing.project_id = Number(projectSelect.value);
          existing.group_id = Number(groupSelect.value);
          existing.priority = priority;
          existing.test_purpose = testPurpose;
          existing.ekn = isEknMode ? ekn : '';
          existing.sync_status = 'local';
          existing.updated_at = now;
          this.plugin.requestsDb.update(existing.id, existing);

          // Добавление методов: каждая под-заявка наследует поля и получает тот же NNN
          // (сервер переиспользует номер родителя, пока он в статусе new). Чекбоксы
          // «добавить методы» живут в addDiv (не methodsDiv — там текущий метод,
          // все чекбоксы disabled). addedPairs уже посчитан выше (перед валидацией
          // целевых показателей).
          let addedCount = 0;
          if (addedPairs.length > 0) {
            addedPairs.forEach(([mid, lid], i) => {
              const draft: LabRequest = {
                id: -(Date.now() + i),
                number_seq: 0,
                number_year: 0,
                parent_id: existing.id,
                title: objectName,
                description: descInput.value.trim(),
                object_id: objectId,
                project_id: Number(projectSelect.value),
                group_id: Number(groupSelect.value),
                owner_email: this.myEmail,
                status: 'new',
                priority,
                test_purpose: testPurpose,
                ekn: isEknMode ? ekn : '',
                external_id: '',
                method_id: mid,
                lab_id: lid,
                customer_number: '',
                lab_number: '',
                inventor_id: 0,
                report_date: '',
                samples_in_date: '',
                exp_date: '',
                amb_temp: '',
                amb_pres: '',
                amb_moist: '',
                files: [],
                created_at: now,
                updated_at: now,
                sync_status: 'local',
              };
              const nums = this.buildDraftNumbers(draft);
              if (nums) {
                draft.customer_number = nums.customer;
                draft.lab_number = nums.lab;
              }
              this.plugin.requestsDb.add(draft);
              addedCount++;
            });
          }
          await this.plugin.requestsDb.save();
          // Синхронизация сразу после сохранения (2026-08-24, по прямому запросу
          // пользователя) — раньше правки лежали в локальном кэше со статусом
          // "local" до отдельного клика по "Синхронизация", из-за чего сервер
          // мог долго не видеть актуальные данные (найдено на живом кейсе:
          // целевой показатель, введённый здесь, не долетал до сервера, пока
          // пользователь не синхronизировал вручную). Ошибка сети не откатывает
          // локальное сохранение — просто предупреждаем, правка всё равно
          // останется в очереди на следующую синхронизацию.
          let synced = true;
          try {
            await this.plugin.syncService.sync();
          } catch (e: unknown) {
            synced = false;
            new Notice(`Заявка сохранена локально, но синхронизация не выполнена: ${errorMessage(e)}`);
          }
          if (synced) {
            new Notice(addedCount > 0
              ? `Заявка обновлена и отправлена на сервер; добавлено под-заявок по методам: ${addedCount}`
              : 'Заявка обновлена и отправлена на сервер');
          }
          this.renderRequestDetail(this.plugin.requestsDb.getById(existing.id) || existing);
        } else {
          // Один запрос → N под-заявок с общим group_key (сервер выделит один NNN группе).
          const groupKey = String(Date.now()) + '-' + Math.floor(Math.random() * 1000);
          const base: Partial<LabRequest> = {
            number_seq: 0,
            number_year: 0,
            title: objectName,
            description: descInput.value.trim(),
            object_id: objectId,
            project_id: Number(projectSelect.value),
            group_id: Number(groupSelect.value),
            owner_email: this.myEmail,
            status: 'new',
            priority,
            test_purpose: testPurpose,
            ekn: isEknMode ? ekn : '',
            files: [],
            created_at: now,
            updated_at: now,
            sync_status: 'local',
          };
          methodLabPairs.forEach(([mid, lid], i) => {
            const newReq: LabRequest = {
              ...(base as LabRequest),
              id: i === 0 ? Date.now() + Math.floor(Math.random() * 1000) : -(Date.now() + i),
              method_id: mid,
              lab_id: lid,
              customer_number: '',
              lab_number: '',
              group_key: methodLabPairs.length > 1 ? groupKey : undefined,
            };
            this.plugin.requestsDb.add(newReq);
          });
          await this.plugin.requestsDb.save();
          let created = true;
          try {
            await this.plugin.syncService.sync();
          } catch (e: unknown) {
            created = false;
            new Notice(`Заявка сохранена локально, но синхронизация не выполнена: ${errorMessage(e)}`);
          }
          if (created) {
            new Notice(methodLabPairs.length > 1
              ? `Заявка создана как ${methodLabPairs.length} под-заявки (по методу) и отправлена на сервер`
              : 'Заявка создана и отправлена на сервер');
          }
          this.renderView();
        }
      } catch (e: unknown) {
        new Notice(`Ошибка: ${errorMessage(e)}`);
        saveBtn.setText('💾 Сохранить');
        saveBtn.removeAttribute('disabled');
        cancelBtn.removeAttribute('disabled');
      }
    });
  }

  /** Поиск ЕКН через sbe-ekn: подсказки, выбор карточки. */
  private async searchEkn(
    query: string,
    hintsEl: HTMLElement,
    onPick: (product: { ekn: string; name: string; thickness: string; sto_number: string; sto_name: string }) => void,
  ): Promise<void> {
    try {
      const eknService = await getService('sbe-ekn');
      const results = await eknService.search(query);
      hintsEl.empty();
      for (const r of results.slice(0, 8)) {
        const item = hintsEl.createDiv({ cls: 'tn-req-ekn-hint' });
        item.createDiv({ cls: 'tn-req-ekn-hint-code' }).setText(r.ekn);
        item.createDiv({ cls: 'tn-req-meta' }).setText(r.name || '—');
        item.addEventListener('click', () => {
          onPick({ ekn: r.ekn, name: r.name, thickness: r.thickness, sto_number: r.sto_number, sto_name: r.sto_name });
        });
      }
    } catch (e: unknown) {
      console.warn('Заявки: не удалось найти ЕКН в sbe-ekn:', errorMessage(e));
    }
  }

  /** Точный лукап ЕКН по полному 6-значному номеру: автозаполняет название/
   * толщину и показывает статус, либо «Неизвестный продукт» — тогда заказчик
   * вводит данные сам (сохраняются в справочнике при сохранении заявки, см.
   * saveManualEknProduct). */
  private async lookupEknExact(
    ekn: string,
    nameInput: HTMLInputElement,
    thickInput: HTMLInputElement,
    statusEl: HTMLElement,
  ): Promise<ObjectCharacteristics['ekn_snapshot'] | null> {
    const snapshot = await this.plugin.syncService.getEknProduct(ekn);
    if (snapshot) {
      nameInput.value = snapshot.name || '';
      if (snapshot.thickness) thickInput.value = snapshot.thickness;
      statusEl.setText(`📄 Найдено в справочнике: ${snapshot.name}${snapshot.thickness ? ' · ' + snapshot.thickness : ''}${snapshot.sto_number ? ' · ' + snapshot.sto_number : ''}`);
    } else {
      statusEl.setText('⚠️ Неизвестный продукт, введите название');
    }
    return snapshot;
  }

  /** Перерисовывает чекбоксы определяемых показателей по выбранным методам. */
  /** «Целевой показатель» — один обязательный выбор на каждый выбранный метод
   * (2026-08-21, заменяет информационный список «Определяемые показатели»).
   * Предзаполняется из ekn_snapshot.fire_groups (см. FIRE_GROUP_FIELD_BY_METHOD_CODE),
   * если распознано и входит в список показателей метода; иначе выбор строго
   * ручной — selectedTargets мутируется в месте (передаётся по ссылке, читается
   * при валидации перед сохранением). */
  private updateIndicators(
    methodsDiv: HTMLElement,
    addDiv: HTMLElement,
    indicatorsDiv: HTMLElement,
    eknSnapshot: import('../types/requests').ObjectCharacteristics['ekn_snapshot'] | null,
    selectedTargets: Map<number, string>,
  ): void {
    const checkedMethodIds: number[] = [];
    for (const src of [methodsDiv, addDiv]) {
      for (const cb of Array.from(src.querySelectorAll<HTMLInputElement>('input[type="checkbox"]:checked'))) {
        checkedMethodIds.push(Number(cb.value.split(':')[0]));
      }
    }
    // Забываем цели методов, которые больше не выбраны — иначе при повторном
    // выборе того же метода позже подставится устаревшее ручное значение.
    for (const mid of Array.from(selectedTargets.keys())) {
      if (!checkedMethodIds.includes(mid)) selectedTargets.delete(mid);
    }

    indicatorsDiv.empty();
    if (checkedMethodIds.length === 0) {
      indicatorsDiv.createDiv({ cls: 'tn-req-meta' }).setText('Целевой показатель появится после выбора методов');
      return;
    }

    const methods = this.plugin.requestsDb.getMethods();
    const fireGroups = eknSnapshot?.fire_groups;
    const seenMethodIds = new Set<number>();
    for (const mid of checkedMethodIds) {
      if (seenMethodIds.has(mid)) continue; // один метод может встретиться и в methodsDiv, и в addDiv
      seenMethodIds.add(mid);
      const m = methods.find(md => md.id === mid);
      if (!m || !Array.isArray(m.determinable_indicators) || m.determinable_indicators.length === 0) continue;

      if (!selectedTargets.has(mid)) {
        const qrcField = FIRE_GROUP_FIELD_BY_METHOD_CODE[m.code];
        const autoValue = qrcField ? fireGroups?.[qrcField as keyof typeof fireGroups] : undefined;
        if (autoValue && m.determinable_indicators.includes(autoValue)) {
          selectedTargets.set(mid, autoValue);
        }
      }

      const groupDiv = indicatorsDiv.createDiv({ cls: 'tn-req-mb8' });
      groupDiv.createDiv({ cls: 'tn-req-meta tn-req-mb4' }).setText(`${m.code} — целевой показатель:`);
      for (const ind of m.determinable_indicators) {
        const wrapper = groupDiv.createEl('label', { cls: 'tn-req-filter-label' });
        const radio = wrapper.createEl('input', {
          attr: { type: 'radio', name: `tn-req-target-${mid}`, value: ind },
          cls: 'tn-req-cb',
        });
        radio.checked = selectedTargets.get(mid) === ind;
        radio.addEventListener('change', () => {
          if (radio.checked) selectedTargets.set(mid, ind);
        });
        wrapper.createEl('span').setText(` ${ind}`);
      }
    }
  }

  // ---- Форма создания проекта ----

  private showCreateProjectForm(): void {
    const container = this.bodyEl;
    container.empty();

    const backBtn = container.createEl('button', { text: '← Назад', cls: 'tn-btn tn-btn-ghost' });
    backBtn.addEventListener('click', () => this.renderView());

    container.createEl('h3', { text: '📁 Новый проект' });

    const parentLabel = container.createEl('label', { text: 'Родительский проект (для подпроекта)', cls: 'tn-req-label' });
    const parentSelect = container.createEl('select', { cls: 'tn-req-select' });
    parentSelect.createEl('option', { value: '0', text: '— Корневой проект —' });
    for (const p of this.plugin.requestsDb.getProjects()) {
      parentSelect.createEl('option', { value: String(p.id), text: `${p.code}${p.name ? ' — ' + p.name : ''}` });
    }

    const codeLabel = container.createEl('label', { text: 'Код проекта (уникальный)', cls: 'tn-req-label' });
    const codeInput = container.createEl('input', { attr: { type: 'text', placeholder: 'Например: ЕКН-2026-001' }, cls: 'tn-req-input' });

    const nameLabel = container.createEl('label', { text: 'Название', cls: 'tn-req-label' });
    const nameInput = container.createEl('input', { attr: { type: 'text' }, cls: 'tn-req-input' });

    const descLabel = container.createEl('label', { text: 'Описание', cls: 'tn-req-label' });
    const descInput = container.createEl('textarea', { cls: 'tn-req-textarea' });

    const eknWrapper = container.createEl('label', { cls: 'tn-req-filter-label tn-req-mb8' });
    const eknCb = eknWrapper.createEl('input', { attr: { type: 'checkbox' }, cls: 'tn-req-cb' });
    eknWrapper.createEl('span').setText(' Проект ЕКН (серийная продукция)');

    const groupLabel = container.createEl('label', { text: 'Группа (видимость)', cls: 'tn-req-label' });
    const groupSelect = container.createEl('select', { cls: 'tn-req-select' });
    groupSelect.createEl('option', { value: '0', text: '— Публичный —' });
    for (const g of this.plugin.requestsDb.getGroups()) {
      groupSelect.createEl('option', { value: String(g.id), text: g.name });
    }

    container.createEl('h4', { text: 'Источник — почта (авто-маршрутизация писем)' });
    container.createEl('p', {
      text: 'Заявка, пришедшая по почте без своего ЕКН-автопроекта, попадёт в этот проект, '
        + 'если совпадёт хотя бы одно условие ниже. Пусто — проект не участвует в автоматическом распределении почты.',
      cls: 'tn-req-hint',
    });
    const triggerEknLabel = container.createEl('label', { text: 'Триггер: точный ЕКН образца', cls: 'tn-req-label' });
    const triggerEknInput = container.createEl('input', { attr: { type: 'text', placeholder: 'Например: 123456' }, cls: 'tn-req-input' });
    const triggerSenderLabel = container.createEl('label', { text: 'Триггер: отправитель или домен', cls: 'tn-req-label' });
    const triggerSenderInput = container.createEl('input', { attr: { type: 'text', placeholder: 'user@company.ru или @company.ru' }, cls: 'tn-req-input' });

    const btnRow = container.createDiv({ cls: 'tn-req-header tn-req-mt12' });
    const saveBtn = btnRow.createEl('button', { text: '💾 Создать проект', cls: 'tn-btn tn-btn-primary' });
    const cancelBtn = btnRow.createEl('button', { text: 'Отмена', cls: 'tn-btn tn-btn-ghost' });
    cancelBtn.addEventListener('click', () => this.renderView());

    saveBtn.addEventListener('click', async () => {
      const code = codeInput.value.trim();
      if (!code) { new Notice('Введите код проекта'); return; }
      saveBtn.setText('⏳');
      saveBtn.setAttr('disabled', 'true');
      try {
        await this.plugin.syncService.createProject({
          parent_id: Number(parentSelect.value),
          code,
          name: nameInput.value.trim(),
          description: descInput.value.trim(),
          is_ekn: eknCb.checked,
          group_id: Number(groupSelect.value),
          mail_trigger_ekn: triggerEknInput.value.trim(),
          mail_trigger_sender: triggerSenderInput.value.trim(),
        });
        new Notice('Проект создан');
        await this.syncAndRender();
      } catch (e: unknown) {
        new Notice(`Ошибка: ${errorMessage(e)}`);
        saveBtn.setText('💾 Создать проект');
        saveBtn.removeAttribute('disabled');
      }
    });
  }

  private showEditProjectForm(project: LabProject): void {
    const container = this.bodyEl;
    container.empty();

    const backBtn = container.createEl('button', { text: '← Назад', cls: 'tn-btn tn-btn-ghost' });
    backBtn.addEventListener('click', () => this.renderView());

    container.createEl('h3', { text: `📁 Проект: ${project.code}` });

    const nameLabel = container.createEl('label', { text: 'Название', cls: 'tn-req-label' });
    const nameInput = container.createEl('input', { attr: { type: 'text' }, cls: 'tn-req-input' });
    nameInput.value = project.name || '';

    const descLabel = container.createEl('label', { text: 'Описание', cls: 'tn-req-label' });
    const descInput = container.createEl('textarea', { cls: 'tn-req-textarea' });
    descInput.value = project.description || '';

    const codeLabel = container.createEl('label', { text: 'Код проекта (уникальный)', cls: 'tn-req-label' });
    const codeInput = container.createEl('input', { attr: { type: 'text', placeholder: 'Например: ЕКН-2026-001' }, cls: 'tn-req-input' });
    codeInput.value = project.code;

    // Смена родительского проекта (2026-09-02) — раньше parent_id задавался только
    // при создании; сервер защищён от цикла (project_id/потомки), см. lab-service
    // projects.go handleUpdateProject.
    const parentLabel = container.createEl('label', { text: 'Родительский проект (для подпроекта)', cls: 'tn-req-label' });
    const parentSelect = container.createEl('select', { cls: 'tn-req-select' });
    parentSelect.createEl('option', { value: '0', text: '— Корневой проект —' });
    for (const p of this.plugin.requestsDb.getProjects()) {
      if (p.id === project.id) continue;
      parentSelect.createEl('option', { value: String(p.id), text: `${p.code}${p.name ? ' — ' + p.name : ''}` });
    }
    parentSelect.value = String(project.parent_id || 0);

    const groupLabel = container.createEl('label', { text: 'Группа (видимость)', cls: 'tn-req-label' });
    const groupSelect = container.createEl('select', { cls: 'tn-req-select' });
    groupSelect.createEl('option', { value: '0', text: '— Публичный —' });
    for (const g of this.plugin.requestsDb.getGroups()) {
      groupSelect.createEl('option', { value: String(g.id), text: g.name });
    }
    groupSelect.value = String(project.group_id || 0);

    container.createEl('h4', { text: 'Источник — почта (авто-маршрутизация писем)' });
    container.createEl('p', {
      text: 'Заявка, пришедшая по почте без своего ЕКН-автопроекта, попадёт в этот проект, '
        + 'если совпадёт хотя бы одно условие ниже. Пусто — проект не участвует в автоматическом распределении почты.',
      cls: 'tn-req-hint',
    });
    const triggerEknLabel = container.createEl('label', { text: 'Триггер: точный ЕКН образца', cls: 'tn-req-label' });
    const triggerEknInput = container.createEl('input', { attr: { type: 'text', placeholder: 'Например: 123456' }, cls: 'tn-req-input' });
    triggerEknInput.value = project.mail_trigger_ekn || '';
    const triggerSenderLabel = container.createEl('label', { text: 'Триггер: отправитель или домен', cls: 'tn-req-label' });
    const triggerSenderInput = container.createEl('input', { attr: { type: 'text', placeholder: 'user@company.ru или @company.ru' }, cls: 'tn-req-input' });
    triggerSenderInput.value = project.mail_trigger_sender || '';

    const btnRow = container.createDiv({ cls: 'tn-req-header tn-req-mt12' });
    const saveBtn = btnRow.createEl('button', { text: '💾 Сохранить', cls: 'tn-btn tn-btn-primary' });
    const cancelBtn = btnRow.createEl('button', { text: 'Отмена', cls: 'tn-btn tn-btn-ghost' });
    cancelBtn.addEventListener('click', () => this.renderView());

    saveBtn.addEventListener('click', async () => {
      const code = codeInput.value.trim();
      if (!code) { new Notice('Введите код проекта'); return; }
      saveBtn.setText('⏳');
      saveBtn.setAttr('disabled', 'true');
      try {
        await this.plugin.syncService.updateProject(project.id, {
          code,
          name: nameInput.value.trim(),
          description: descInput.value.trim(),
          group_id: Number(groupSelect.value),
          parent_id: Number(parentSelect.value),
          mail_trigger_ekn: triggerEknInput.value.trim(),
          mail_trigger_sender: triggerSenderInput.value.trim(),
        });
        new Notice('Проект обновлён');
        await this.syncAndRender();
      } catch (e: unknown) {
        new Notice(`Ошибка: ${errorMessage(e)}`);
        saveBtn.setText('💾 Сохранить');
        saveBtn.removeAttribute('disabled');
      }
    });
  }

  // ---- Группы ----

  private renderGroupsView(): void {
    const container = this.bodyEl;
    container.empty();

    const header = container.createDiv({ cls: 'tn-req-header' });
    if (this.canEdit) {
      const addBtn = header.createEl('button', { text: '➕ Создать группу', cls: 'tn-btn tn-btn-primary' });
      addBtn.addEventListener('click', () => this.showCreateGroupForm());
    }

    const groups = this.plugin.requestsDb.getGroups();
    if (groups.length === 0) {
      container.createDiv({ cls: 'tn-req-meta tn-req-p24' }).setText('Нет групп. Создайте группу, чтобы делить заявки с коллегами.');
      return;
    }

    for (const g of groups) {
      const card = container.createDiv({ cls: 'tn-req-group-card tn-req-mb12' });
      const cardHeader = card.createDiv({ cls: 'tn-req-flex tn-req-mb8' });
      cardHeader.createEl('strong', { text: g.name });
      cardHeader.createDiv({ cls: 'tn-req-meta' }).setText(`Владелец: ${g.owner_email}`);
      const isOwner = g.owner_email === this.myEmail || this.isAdmin;
      if (isOwner) {
        // Удаление группы (2026-09-04) — сервер блокирует 409 с русским
        // сообщением, если на группу ещё ссылаются заявки/проекты (см.
        // lab-service groups.go handleDeleteGroup); group_members не блокирует
        // (каскадируется на сервере).
        const deleteGroupBtn = cardHeader.createEl('button', { text: '🗑 Удалить группу', cls: 'tn-btn tn-btn-ghost tn-req-btn-sm' });
        deleteGroupBtn.addEventListener('click', async () => {
          if (!window.confirm(`Удалить группу «${g.name}»? Действие необратимо.`)) return;
          try {
            await this.plugin.syncService.deleteGroup(g.id);
            new Notice('Группа удалена');
            await this.syncAndRender();
            this.renderGroupsView();
          } catch (e: unknown) {
            new Notice(`Ошибка: ${errorMessage(e)}`);
          }
        });
      }

      const mTable = card.createEl('table', { cls: 'tn-table' });
      const mThead = mTable.createEl('thead');
      const mHr = mThead.createEl('tr');
      mHr.createEl('th').setText('Email');
      mHr.createEl('th').setText('Роль');
      if (isOwner) mHr.createEl('th').setText('Действия');
      const mTbody = mTable.createEl('tbody');
      for (const m of g.members) {
        const row = mTbody.createEl('tr');
        row.createEl('td').setText(m.email);
        row.createEl('td').setText(m.role === 'editor' ? 'Редактор' : 'Просмотр');
        if (isOwner) {
          const actionsCell = row.createEl('td');
          const removeBtn = actionsCell.createEl('button', { text: '✖', cls: 'tn-btn tn-btn-ghost tn-req-btn-sm' });
          removeBtn.addEventListener('click', async () => {
            try {
              await this.plugin.syncService.removeGroupMember(g.id, m.email);
              new Notice(`Участник ${m.email} удалён`);
              await this.syncAndRender();
              this.renderGroupsView();
            } catch (e: unknown) {
              new Notice(`Ошибка: ${errorMessage(e)}`);
            }
          });
        }
      }

      if (isOwner) {
        const addRow = card.createDiv({ cls: 'tn-req-flex tn-req-mt8' });
        const emailInput = addRow.createEl('input', { attr: { type: 'text', placeholder: 'email@tn.ru' }, cls: 'tn-req-input tn-req-member-input' });
        const roleSelect = addRow.createEl('select', { cls: 'tn-req-select tn-req-member-select' });
        roleSelect.createEl('option', { value: 'viewer', text: 'Просмотр' });
        roleSelect.createEl('option', { value: 'editor', text: 'Редактор' });
        const addMemberBtn = addRow.createEl('button', { text: '➕ Добавить', cls: 'tn-btn tn-btn-primary' });
        addMemberBtn.addEventListener('click', async () => {
          const email = emailInput.value.trim();
          if (!email) { new Notice('Введите email'); return; }
          try {
            await this.plugin.syncService.addGroupMember(g.id, email, roleSelect.value);
            new Notice(`Участник ${email} добавлен`);
            await this.syncAndRender();
            this.renderGroupsView();
          } catch (e: unknown) {
            new Notice(`Ошибка: ${errorMessage(e)}`);
          }
        });
      }
    }
  }

  private showCreateGroupForm(): void {
    const container = this.bodyEl;
    container.empty();

    const backBtn = container.createEl('button', { text: '← Назад', cls: 'tn-btn tn-btn-ghost' });
    backBtn.addEventListener('click', () => this.renderGroupsView());

    container.createEl('h3', { text: '👥 Новая группа' });

    const nameLabel = container.createEl('label', { text: 'Название группы', cls: 'tn-req-label' });
    const nameInput = container.createEl('input', { attr: { type: 'text' }, cls: 'tn-req-input' });

    const btnRow = container.createDiv({ cls: 'tn-req-header tn-req-mt12' });
    const saveBtn = btnRow.createEl('button', { text: '💾 Создать группу', cls: 'tn-btn tn-btn-primary' });
    const cancelBtn = btnRow.createEl('button', { text: 'Отмена', cls: 'tn-btn tn-btn-ghost' });
    cancelBtn.addEventListener('click', () => this.renderGroupsView());

    saveBtn.addEventListener('click', async () => {
      const name = nameInput.value.trim();
      if (!name) { new Notice('Введите название группы'); return; }
      saveBtn.setText('⏳');
      saveBtn.setAttr('disabled', 'true');
      try {
        await this.plugin.syncService.createGroup(name);
        new Notice('Группа создана');
        await this.syncAndRender();
        this.renderGroupsView();
      } catch (e: unknown) {
        new Notice(`Ошибка: ${errorMessage(e)}`);
        saveBtn.setText('💾 Создать группу');
        saveBtn.removeAttribute('disabled');
      }
    });
  }

  // ---- Справочники ----

  private renderReferencesView(): void {
    const container = this.bodyEl;
    container.empty();

    const header = container.createDiv({ cls: 'tn-req-header' });
    if (this.canEdit) {
      const objectBtn = header.createEl('button', { text: '➕ Объект', cls: 'tn-btn tn-btn-ghost' });
      objectBtn.addEventListener('click', () => this.showCreateObjectForm());
    }

    this.renderTable(container, 'Лаборатории', 'lab', this.plugin.requestsDb.getLabs());
    this.renderTable(container, 'Методы', 'method', this.plugin.requestsDb.getMethods());
    this.renderTable(container, 'Объекты', 'object', this.plugin.requestsDb.getObjects());
  }

  private renderTable(
    container: HTMLElement,
    title: string,
    kind: 'lab' | 'method' | 'object',
    items: Array<{ id: number; code?: string; name: string; lab_ids?: number[]; description?: string }>,
  ): void {
    const section = container.createDiv({ cls: 'tn-req-mb12' });
    section.createDiv({ cls: 'tn-req-meta tn-req-mb4' }).setText(title);
    const table = section.createEl('table', { cls: 'tn-table' });
    const thead = table.createEl('thead');
    const hr = thead.createEl('tr');
    hr.createEl('th').setText('Код');
    hr.createEl('th').setText('Название');
    if (kind === 'method') hr.createEl('th').setText('Лаборатория');
    hr.createEl('th').setText('Описание');
    if (kind === 'object') hr.createEl('th').setText('');
    const tbody = table.createEl('tbody');
    if (items.length === 0) {
      const row = tbody.createEl('tr');
      const td = row.createEl('td', { cls: 'tn-req-p24' });
      td.setAttr('colspan', kind === 'method' ? '4' : kind === 'object' ? '4' : '3');
      td.setText('Пусто');
      return;
    }
    for (const it of items) {
      const row = tbody.createEl('tr');
      row.createEl('td').setText(it.code || '—');
      row.createEl('td').setText(it.name || '—');
      if (kind === 'method') {
        const labs = (it.lab_ids || [])
          .map(id => this.plugin.requestsDb.getLabs().find(l => l.id === id)?.code)
          .filter((code): code is string => !!code);
        row.createEl('td').setText(labs.length > 0 ? labs.join(', ') : '—');
      }
      row.createEl('td').setText(it.description || '—');
      if (kind === 'object') {
        const actions = row.createEl('td');
        const linkBtn = actions.createEl('button', { text: '→ Заявки', cls: 'tn-btn tn-btn-ghost tn-req-btn-sm' });
        linkBtn.addEventListener('click', () => this.showRequestsForObject(it.id));
      }
    }
  }

  /** Переход из справочника «Объекты» к заявкам конкретного объекта — нужен
   * из-за объединения дублей объектов в справочнике (2026-08-21): у одного
   * объекта может быть много заявок, иначе не отличить, какая к нему относится. */
  private showRequestsForObject(objectId: number): void {
    this.selectedObjectId = objectId;
    this.key = 'requests';
    this.syncNavActive();
    void this.renderPage();
  }

  private showCreateObjectForm(): void {
    const container = this.bodyEl;
    container.empty();
    const backBtn = container.createEl('button', { text: '← Назад', cls: 'tn-btn tn-btn-ghost' });
    backBtn.addEventListener('click', () => this.renderReferencesView());
    container.createEl('h3', { text: '🔬 Новый объект' });

    const nameInput = this.labeledInput(container, 'Название', '');
    const descInput = this.labeledTextarea(container, 'Описание');

    const btnRow = container.createDiv({ cls: 'tn-req-header tn-req-mt12' });
    const saveBtn = btnRow.createEl('button', { text: '💾 Создать', cls: 'tn-btn tn-btn-primary' });
    const cancelBtn = btnRow.createEl('button', { text: 'Отмена', cls: 'tn-btn tn-btn-ghost' });
    cancelBtn.addEventListener('click', () => this.renderReferencesView());

    saveBtn.addEventListener('click', async () => {
      const name = nameInput.value.trim();
      if (!name) { new Notice('Введите название объекта'); return; }
      saveBtn.setText('⏳');
      saveBtn.setAttr('disabled', 'true');
      try {
        await this.plugin.syncService.createObject(name, descInput.value.trim(), {});
        new Notice('Объект создан');
        await this.syncAndRender();
        this.renderReferencesView();
      } catch (e: unknown) {
        new Notice(`Ошибка: ${errorMessage(e)}`);
        saveBtn.setText('💾 Создать');
        saveBtn.removeAttribute('disabled');
      }
    });
  }

  private labeledInput(container: HTMLElement, label: string, placeholder: string): HTMLInputElement {
    container.createEl('label', { text: label, cls: 'tn-req-label' });
    return container.createEl('input', { attr: { type: 'text', placeholder }, cls: 'tn-req-input' });
  }

  private labeledTextarea(container: HTMLElement, label: string): HTMLTextAreaElement {
    container.createEl('label', { text: label, cls: 'tn-req-label' });
    return container.createEl('textarea', { cls: 'tn-req-textarea' });
  }

  async syncAndRender(): Promise<void> {
    try {
      await this.plugin.syncService.sync();
      this.lastSyncOkAt = new Date();
      this.lastSyncError = '';
      this.rerenderSidebar();
      await this.renderPage();
    } catch (e: unknown) {
      this.lastSyncError = errorMessage(e);
      new Notice(`Заявки: синхронизация не выполнена — ${this.lastSyncError}`);
      this.rerenderSidebar();
      await this.renderPage();
    }
  }

}
