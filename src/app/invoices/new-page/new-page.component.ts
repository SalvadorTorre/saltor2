import { ProformaService } from '../../core/services/proforma/proforma.service';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Component, DestroyRef, inject, ElementRef, EventEmitter, Input, OnChanges, OnInit, Output, SimpleChanges } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute } from '@angular/router';
import { InvoiceFormModel, InvoiceLine, ClientRecord, ProductRecord, NcfSequence, NcfType, RncRecord } from '../../app.models';
import { AppDataService } from '../../app-data.service';
import { DgiiInvoiceStatus, EditableInvoiceData, InvoiceRow, InvoicesService } from '../../core/services/invoices/invoices.service';
import { InvoiceConsultationPageComponent } from '../consultation-page/consultation-page.component';
import { NcfTypesService } from '../../core/services/ncf-types/ncf-types.service';
import { ProductsService } from '../../core/services/products/products.service';
import { RncService } from '../../core/services/rnc/rnc.service';
import { ClientsService } from '../../core/services/clients/clients.service';
import { PaymentMethod, PaymentMethodsService } from '../../core/services/payment-methods/payment-methods.service';
import { EcfService } from '../../core/services/ecf/ecf.service';
import { QzPrintService } from '../../core/services/printing/qz-print.service';
import { InvoicePrintService } from '../../core/services/printing/invoice-print.service';
import { SalesOrderSlipService } from '../../core/services/printing/sales-order-slip.service';
import { CompanyPrintSettingsService } from '../../core/services/printing/company-print-settings.service';
import { BillingMode, CompanyBillingModeService } from '../../core/services/printing/company-billing-mode.service';
import { AuthService } from '../../core/services/auth/auth.service';
import { CompaniesService } from '../../core/services/companies/companies.service';
import { ReceivablesService } from '../../core/services/receivables/receivables.service';
import { SalesOrdersService } from '../../core/services/sales-orders/sales-orders.service';
import { OrdersConsultationPageComponent } from '../../transactions/orders-consultation-page/orders-consultation-page.component';
import Swal from 'sweetalert2';
import * as QRCode from 'qrcode';
import * as JsBarcodeModule from 'jsbarcode';

import { PermissionsService } from '../../core/services/permissions/permissions.service';
/** Código QR como SVG (vector): nítido en la térmica, sin el suavizado de una imagen reducida. */
async function qrSvgDataUrl(value: string): Promise<string> {
  const svg: string = await (QRCode as any).toString(value, { type: 'svg', errorCorrectionLevel: 'L', margin: 4 });
  const crisp = svg.includes('shape-rendering') ? svg : svg.replace('<svg ', '<svg shape-rendering="crispEdges" ');
  return 'data:image/svg+xml;base64,' + btoa(unescape(encodeURIComponent(crisp)));
}

interface InvoiceFormModelExtended extends InvoiceFormModel {
  customerPhone: string;
  customerEmail: string;
  customerAddress: string;
  customerCity: string;
}

@Component({
  selector: 'app-invoice-new-page',
  standalone: true,
  imports: [CommonModule, FormsModule, InvoiceConsultationPageComponent, OrdersConsultationPageComponent],
  templateUrl: './new-page.component.html',
  styleUrls: ['./new-page.component.scss']
})
export class InvoiceNewPageComponent implements OnInit, OnChanges {
  /** Accesos del usuario (Configuración › Usuarios › Accesos). */
  private readonly perms = inject(PermissionsService);
  /** La ruta Transacciones → Orden de venta reutiliza el formulario sin tocar Facturación. */
  @Input() saleOrder = false;
  /** Caja › Facturar órdenes: el formulario va incrustado (sin pestañas) y factura la orden elegida. */
  @Input() embedded = false;
  @Input() embeddedOrderId: number | null = null;
  /** Avisa cuando se guardó una factura (para refrescar la lista de órdenes pendientes). */
  @Output() invoiceCompleted = new EventEmitter<string>();
  quotationNumber = '';
  private readonly proforma = inject(ProformaService);
  proformaEnabled = false;
  private readonly destroyRef = inject(DestroyRef);
  billingTab: 'create' | 'consultation' = 'create';
  /** Empresa con Facturación solo de consulta (Configuración → Otros): no se crean ni editan facturas aquí. */
  billingReadOnly = false;
  ncfTypes: string[] = [];
  paymentMethods: PaymentMethod[] = [];
  paymentMethodCode = 1;

  get products(): ProductRecord[] {
    return this.data.products;
  }

  get clients(): ClientRecord[] {
    return this.data.clients;
  }

  get filteredRncClients(): ClientRecord[] {
    const q = this.invoiceForm.rnc.trim().toLowerCase();
    if (!q) return this.clients.slice(0, 50);
    return this.clients.filter((c) => c.documentNumber.toLowerCase().includes(q)).slice(0, 50);
  }

  get filteredRncRecords(): RncRecord[] {
    const q = this.invoiceForm.rnc.trim().toLowerCase();
    if (!q) return [];
    return this.data.rncRecords.filter((r) => r.rnc.toLowerCase().includes(q)).slice(0, 50);
  }

  get allRncSuggestions(): { source: 'client' | 'rnc'; client?: ClientRecord; record?: RncRecord; displayLabel: string; displayValue: string; }[] {
    const q = this.invoiceForm.rnc.trim().toLowerCase();
    if (!q) return [];
    const fromClients = this.filteredRncClients.map((c) => ({
      source: 'client' as const,
      client: c,
      displayLabel: `${c.documentNumber} - ${c.fullName}${c.companyName ? ` (${c.companyName})` : ''}`,
      displayValue: c.documentNumber
    }));
    const usedDocs = new Set(fromClients.map((x) => x.displayValue.toLowerCase()));
    const fromRncRecords = this.filteredRncRecords
      .filter((r) => !usedDocs.has(r.rnc.toLowerCase()))
      .map((r) => ({
        source: 'rnc' as const,
        record: r,
        displayLabel: `${r.rnc} - ${r.legalName} [RNC DGII]`,
        displayValue: r.rnc
      }));
    return [...fromClients, ...fromRncRecords].slice(0, 50);
  }

  /**
   * Búsqueda de clientes igual que la de productos (y que Cotización): primero los que EMPIEZAN con lo
   * digitado (nombre, RNC/cédula, código o empresa); si no hay, los que lo CONTIENEN. Orden alfabético.
   */
  get filteredCustomerClients(): ClientRecord[] {
    const value = this.invoiceForm.customerName.trim().toLocaleLowerCase();
    if (!value || value === 'cliente contado') return [];
    const fields = (client: ClientRecord) => [client.fullName, client.documentNumber, client.code, client.companyName ?? ''].map((item) => String(item ?? '').trim().toLocaleLowerCase());
    const sortName = (client: ClientRecord) => String(client.fullName ?? '').trim().replace(/^[^\p{L}\p{N}]+/u, '');
    const byName = (list: ClientRecord[]) => list.sort((a, b) => sortName(a).localeCompare(sortName(b), 'es', { sensitivity: 'base', numeric: true })).slice(0, 100);
    const digits = /[a-z]/i.test(value) ? '' : value.replace(/\D/g, '');
    const docDigits = (client: ClientRecord) => String(client.documentNumber ?? '').replace(/\D/g, '');
    const startsWith = this.clients.filter((client) => fields(client).some((item) => item.startsWith(value)) || (digits.length >= 3 && docDigits(client).startsWith(digits)));
    return byName(startsWith.length ? startsWith : this.clients.filter((client) => fields(client).some((item) => item.includes(value)) || (digits.length >= 3 && docDigits(client).includes(digits))));
  }
  customerSuggestOpen = false;
  activeCustomerIndex = 0;
  onInvoiceCustomerFocus(): void { this.customerSuggestOpen = true; this.activeCustomerIndex = 0; }
  onInvoiceCustomerKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter') return;
    if (event.key === 'Escape') { this.customerSuggestOpen = false; return; }
    const list = this.filteredCustomerClients;
    if (!list.length || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return;
    event.preventDefault();
    this.customerSuggestOpen = true;
    const direction = event.key === 'ArrowDown' ? 1 : -1;
    this.activeCustomerIndex = (this.activeCustomerIndex + direction + list.length) % list.length;
    window.setTimeout(() => document.querySelector('.customer-suggestion--active')?.scrollIntoView({ block: 'nearest' }));
  }
  /** Clic en un cliente de la lista: se cargan sus datos y el cursor pasa al siguiente campo. */
  selectCustomerSuggestion(client: ClientRecord): void {
    this.chooseCustomer(client);
    const input = this.el.nativeElement.querySelector('input[name="invoiceCustomer"]') as HTMLInputElement | null;
    if (input) this.focusNextField({ target: input, preventDefault: () => undefined } as unknown as Event);
  }
  private chooseCustomer(client: ClientRecord): void {
    this.customerSuggestOpen = false;
    this.populateCustomerFields(client);
    this.invoiceForm.customerName = client.fullName;
    this.isRncInvalid = false;
    this.applyNcfTypeByRnc(client);
    this.invoiceMessage = `Cliente seleccionado: ${client.fullName}.`;
  }
  /** RNC (9 dígitos) o cédula (11) del cliente, sea cual sea su tipo de documento; un código interno no se usa. */
  private clientFiscalDocument(client: ClientRecord): string {
    const document = String(client.documentNumber ?? '').trim();
    const digits = document.replace(/\D/g, '');
    return digits.length === 9 || digits.length === 11 ? document : '';
  }

  ncfSequences: NcfSequence[] = [
    {
      id: 1,
      companyId: 1,
      ncfType: '01 - Credito Fiscal',
      series: 'E31',
      rangeStart: 'E3100000001',
      rangeEnd: 'E3100000500',
      authorizedAt: '01/01/2026',
      expiresAt: '30/12/2026',
      used: 124,
      total: 500,
      status: 'Activa',
      alert: false,
      alertPercent: 80
    },
    {
      id: 2,
      companyId: 1,
      ncfType: '02 - Consumo',
      series: 'E32',
      rangeStart: 'E3200000001',
      rangeEnd: 'E3200001000',
      authorizedAt: '01/01/2026',
      expiresAt: '30/12/2026',
      used: 849,
      total: 1000,
      status: 'Activa',
      alert: true,
      alertPercent: 80
    },
    {
      id: 3,
      companyId: 2,
      ncfType: '01 - Credito Fiscal',
      series: 'E41',
      rangeStart: 'E4100000001',
      rangeEnd: 'E4100000300',
      authorizedAt: '15/01/2026',
      expiresAt: '15/12/2026',
      used: 300,
      total: 300,
      status: 'Agotada',
      alert: true,
      alertPercent: 80
    },
    {
      id: 4,
      companyId: 3,
      ncfType: '04 - Nota de Credito',
      series: 'B11',
      rangeStart: 'B1100000001',
      rangeEnd: 'B1100000200',
      authorizedAt: '01/02/2025',
      expiresAt: '01/02/2026',
      used: 88,
      total: 200,
      status: 'Vencida',
      alert: false,
      alertPercent: 80
    },
    {
      id: 5,
      companyId: 2,
      ncfType: '14 - Regimen Especial',
      series: 'A12',
      rangeStart: 'A1200000001',
      rangeEnd: 'A1200000400',
      authorizedAt: '01/03/2026',
      expiresAt: '01/03/2027',
      used: 120,
      total: 400,
      status: 'Activa',
      alert: false,
      alertPercent: 80
    }
  ];

  selectedClient: ClientRecord | null = null;
  invoiceCounter = 1;
  invoiceMessage = 'Completa la informacion y agrega productos para generar la factura.';
  invoiceForm: InvoiceFormModelExtended = {
    customerId: null,
    customerName: '',
    rnc: '',
    invoiceNumber: '',
    invoiceDate: new Date().toISOString().slice(0, 10),
    ncfType: '02 - Consumo',
    ncf: '',
    paymentMethod: 'Contado',
    notes: '',
    customerPhone: '',
    customerEmail: '',
    customerAddress: '',
    customerCity: ''
  };
  invoiceLines: InvoiceLine[] = [];
  readonly invoiceTableRowCount = 10;
  isSavingInvoice = false;
  isClearConfirmationVisible = false;
  isPaymentConfirmationVisible = false;
  paymentReceived = 0;
  isRncInvalid = false;
  isSendingDgii = false;
  isDgiiSendConfirmationVisible = false;
  dgiiDialog: 'processing' | 'success' | 'error' | null = null;
  dgiiDialogMessage = '';
  savedInvoice: InvoiceRow | null = null;
  private savedAsProforma = false;
  private editingExistingInvoiceId: number | null = null;
  isViewingOrder = false;
  private nextInvoiceLineId = 1;

  editingLineId: number | null = null;
  lineEditorForm = {
    code: '',
    productName: '',
    productId: null as number | null,
    quantity: 1,
    unitPrice: 0,
    total: 0
  };
  lineEditorMessage = '';
  /** Orden de venta: porciento de descuento de la línea que se está agregando o editando. */
  lineEditorDiscount = 0;
  /** Precio del producto antes del descuento (el campo Precio muestra el precio ya descontado). */
  private lineEditorBasePrice = 0;
  productSuggestionField: 'code' | 'name' | null = null;
  activeProductSuggestionIndex = 0;

  private readonly defaultNcfElectronic31 = '31 - Factura de Credito Fiscal Electronica';
  private readonly defaultNcfElectronic32 = '32 - Factura de Consumo Electronica';

  constructor(
    public data: AppDataService,
    private el: ElementRef<HTMLElement>,
    private readonly invoicesService: InvoicesService,
    private readonly ncfTypesService: NcfTypesService,
    private readonly productsService: ProductsService,
    private readonly rncService: RncService,
    private readonly clientsService: ClientsService,
    private readonly paymentMethodsService: PaymentMethodsService,
    private readonly ecfService: EcfService,
    private readonly qzPrintService: QzPrintService,
    private readonly invoicePrint: InvoicePrintService,
    private readonly auth: AuthService,
    private readonly companiesService: CompaniesService,
    private readonly receivablesService: ReceivablesService,
    private readonly billingModeService: CompanyBillingModeService,
    private readonly salesOrdersService: SalesOrdersService,
    private readonly route: ActivatedRoute,
    private readonly orderSlip: SalesOrderSlipService,
    private readonly printSettings: CompanyPrintSettingsService
  ) {
    this.ncfTypes = this.toNcfOptions(this.data.ncfTypeList);
    this.startNewInvoice();
  }

  ngOnInit(): void {
    void this.auth.restoreSession().then(async session => {
      if (!session) return;
      this.proformaEnabled = (await this.proforma.getSettings(session.companyId)).enabled;
      if (this.proformaEnabled && !this.editingExistingInvoiceId) this.invoiceForm.ncfType = this.defaultInvoiceNcfType;
    }).catch(() => this.proformaEnabled = false);
    this.ecfService.updates$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe(event => {
      if (event.kind !== 'FACTURA' || this.savedInvoice?.id !== event.documentId) return;
      this.applyOperationResult(event.result);
    });
    const catalogs = Promise.all([this.loadProducts(), this.loadRncRecords(), this.loadClients()]);
    void this.loadNcfTypes();
    void this.loadPaymentMethods();
    // La cotización se restaura antes de que terminen de cargar clientes, productos y RNC:
    // al terminar, se vuelve a enlazar el cliente, el RNC y los productos.
    void catalogs.then(() => this.resolveQuotationDraftLinks()).catch(() => undefined);
    void this.billingModeService.getMode().then((mode) => this.billingMode = mode);
    void this.printSettings.getOrderSlip().then((enabled) => this.orderSlipMode = enabled);
    if (!this.saleOrder && !this.embedded) {
      void this.printSettings.getBillingReadOnly().then((readOnly) => {
        this.billingReadOnly = readOnly;
        if (readOnly) this.billingTab = 'consultation';
      }).catch(() => this.billingReadOnly = false);
    }
    this.startNewInvoice();
    this.restoreQuotationDraft();
    this.focusRncField();
    const orderToInvoice = Number(this.route.snapshot.queryParamMap.get('orden'));
    if (!this.saleOrder && Number.isInteger(orderToInvoice) && orderToInvoice > 0) {
      void this.prepareInvoiceFromOrder(orderToInvoice);
    } else if (!this.saleOrder && this.embeddedOrderId) {
      void this.prepareInvoiceFromOrder(this.embeddedOrderId);
    }
  }

  ngOnChanges(changes: SimpleChanges): void {
    const change = changes['embeddedOrderId'];
    if (!change || change.firstChange || this.saleOrder) return;
    this.clearInvoice(true);
    if (this.embeddedOrderId) void this.prepareInvoiceFromOrder(this.embeddedOrderId);
  }

  private focusRncField(): void {
    setTimeout(() => {
      const root = this.el.nativeElement;
      const rncInput = root.querySelector<HTMLInputElement>('input[list="invoiceRncDatalist"]');
      if (rncInput) {
        rncInput.focus();
        try {
          rncInput.select();
        } catch {}
      }
    }, 50);
  }

  focusNextField(event: Event): void {
    event.preventDefault();
    if (!(event.target instanceof HTMLElement)) return;
    const root = this.el.nativeElement;
    const selectors =
      'input:not([readonly]):not([disabled]), select:not([readonly]):not([disabled]), textarea:not([readonly]):not([disabled])';
    const fields = Array.from(root.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(selectors)).filter(
      (el) =>
        !el.hasAttribute('disabled') &&
        el.getAttribute('readonly') !== 'true' &&
        el.offsetParent !== null &&
        el.getAttribute('tabindex') !== '-1' &&
        el.getAttribute('name') !== 'invoiceNcfType'
    );
    const idx = fields.indexOf(event.target as any);
    if (idx === -1) return;
    const next = fields[idx + 1];
    if (next) {
      next.focus();
      if ('select' in next && typeof (next as any).select === 'function') {
        try {
          (next as HTMLInputElement).select();
        } catch {}
      }
    }
  }

  /** Mínimo = precio_minimo del producto (piso con E31); Especial = precio especial (piso con E32 / proforma; si no tiene, el mínimo). */
  get lineEditorPriceInfo(): { minimum: number; special: number } | null {
    const product = this.getProductById(this.lineEditorForm.productId);
    if (!product) return null;
    const round2 = (value: number) => Math.round(value * 100) / 100;
    return {
      minimum: round2(this.getInvoiceUnitPrice(product, Number(product.minimumPrice || 0))),
      special: round2(this.getInvoiceUnitPrice(product, Number(product.specialPrice) > 0 ? Number(product.specialPrice) : product.minimumPrice))
    };
  }

  get lineEditorIsEditing(): boolean {
    return this.editingLineId !== null;
  }

  // get lineEditorLabel(): string {
  //   return this.editingLineId !== null ? `Editando linea #${this.editingLineId}` : 'Agregar nueva linea';
  // }

  get invoiceSubtotal(): number {
    return this.invoiceLines.reduce((sum, line) => sum + (line.lineTotal - line.taxAmount), 0);
  }

  get invoiceTaxTotal(): number {
    return this.invoiceLines.reduce((sum, line) => sum + line.taxAmount, 0);
  }

  get invoiceGrandTotal(): number {
    return this.invoiceLines.reduce((sum, line) => sum + line.lineTotal, 0);
  }

  get invoiceSaved(): boolean {
    return this.savedInvoice !== null;
  }

  get isDocumentReadOnly(): boolean { return this.saleOrder && this.isViewingOrder; }

  get availableNcfTypes(): string[] {
    const activeTypes = this.data.ncfTypeList.filter((type) => type.status === 'Activa');
    // Con un RNC validado se habilitan los comprobantes fiscales. Sin RNC,
    // la venta conserva el único tipo visible E32.
    if (!this.saleOrder) {
      if (!this.hasValidInvoiceRnc) return [this.consumerNcfType];
      return this.toNcfOptions(activeTypes.filter((type) => type.type === 1 && type.code !== '332'));
    }
    const allowedTypes = this.hasValidInvoiceRnc
      ? activeTypes.filter((type) => type.type === 1 && type.code !== '32')
      : activeTypes.filter((type) => type.code === '32');
    return this.toNcfOptions(allowedTypes.filter(type => type.code !== '332'));
  }

  get isEditingExistingInvoice(): boolean {
    return this.editingExistingInvoiceId !== null;
  }

  get dgiiStatus(): DgiiInvoiceStatus {
    return this.savedInvoice?.dgii_estado ?? 'No enviado';
  }

  get canSendToDgii(): boolean {
    return this.requiresDgiiOnSave && !['Aceptado', 'Aceptado condicional', 'Rechazado', 'Firmada', 'Preparando envío', 'En cola', 'Enviando DGII', 'En proceso DGII', 'Envío por confirmar'].includes(this.dgiiStatus);
  }

  /** Modo de la empresa: en "Caja" la factura se guarda pendiente y se cobra en Caja → Cobro de facturas. */
  billingMode: BillingMode = 'Directo';
  /** La empresa usa volante con código de barras para las órdenes de venta. */
  orderSlipMode = false;
  /** Lo que lee el escáner en Facturación (número de la orden del volante). */
  scannedOrderCode = '';
  isLoadingScannedOrder = false;
  get isCashierMode(): boolean { return !this.saleOrder && this.billingMode === 'Caja'; }

  get isProforma(): boolean { return !this.saleOrder && (this.savedAsProforma || /(?:^|\D)332(?:\D|$)/.test(this.invoiceForm.ncfType)); }

  get documentName(): string { return this.saleOrder ? 'Orden de venta' : 'Factura'; }

  get documentNumberLabel(): string { return this.saleOrder ? 'No. orden' : 'No. factura'; }

  private isConsumerInvoiceType(value: string): boolean {
    return /(?:^|\D)32(?:\D|$)/.test(value || '') && !/(?:^|\D)332(?:\D|$)/.test(value || '');
  }

  get requiresDgiiOnSave(): boolean {
    if (this.saleOrder) return false;
    // E32 normal se encola; E332 se firma como proforma. Ambos se procesan.
    return true;
  }

  get saveInvoiceLabel(): string {
    if (this.saleOrder) return this.isSavingInvoice ? 'Guardando...' : 'Guardar';
    if (this.isProforma) return this.isSavingInvoice ? 'Guardando...' : 'Guardar';
    if (this.isCashierMode) return this.isSavingInvoice ? 'Enviando a caja...' : 'Guardar y enviar a caja';
    if (this.isSavingInvoice) return this.requiresDgiiOnSave ? 'Guardando y enviando...' : 'Guardando...';
    return this.requiresDgiiOnSave ? 'Guardar y enviar a DGII' : 'Guardar';
  }

  get emptyInvoiceTableRows(): number[] {
    return Array.from({ length: Math.max(0, this.invoiceTableRowCount - this.invoiceLines.length) });
  }

  get invoiceCustomer(): ClientRecord | undefined {
    const id = this.invoiceForm.customerId;
    if (!id) {
      return undefined;
    }
    return this.clients.find((client) => client.id === id);
  }

  getInvoiceProductCode(productId: number | null): string {
    if (!productId) {
      return '---';
    }
    return this.products.find((p) => p.id === productId)?.code ?? '---';
  }

  private getProductById(id: number | null): ProductRecord | undefined {
    if (!id) return undefined;
    return this.products.find((p) => p.id === id);
  }

  get productSuggestions(): ProductRecord[] {
    if (this.lineEditorIsEditing) return [];
    const input = this.productSuggestionField === 'code'
      ? this.lineEditorForm.code
      : this.lineEditorForm.productName;
    const search = input.trim().toLocaleLowerCase();
    if (!search) return [];

    const matchesAtStart = (value: string) => value.trim().toLocaleLowerCase().startsWith(search);
    const sortByDescription = (products: ProductRecord[]) => products
      .sort((a, b) => a.description.localeCompare(b.description, 'es', { sensitivity: 'base' }))
      .slice(0, 50);

    if (this.productSuggestionField === 'code') {
      // Todos los que empiezan con lo digitado, en orden de código (J01C, J02C, J03C… J10C).
      return this.products
        .filter((product) => matchesAtStart(product.code))
        .sort((a, b) => a.code.trim().localeCompare(b.code.trim(), 'es', { numeric: true, sensitivity: 'base' }))
        .slice(0, 300);
    }

    const startsWithProductText = this.products.filter((product) => this.getProductFullDescription(product).toLocaleLowerCase().startsWith(search));
    if (startsWithProductText.length) {
      return sortByDescription(startsWithProductText);
    }

    return sortByDescription(
      this.products.filter((product) => this.getProductFullDescription(product).toLocaleLowerCase().includes(search))
    );
  }

  isActiveProductSuggestion(index: number): boolean {
    return index === this.activeProductSuggestionIndex;
  }

  /** Aviso de qué producto rebaja el inventario cuando el elegido tiene reemplazo. */
  get lineEditorInventoryNotice(): string {
    const product = this.getProductById(this.lineEditorForm.productId);
    const replacementCode = product?.replacementEnabled ? product.replacementCode.trim() : '';
    if (!product || !replacementCode) return '';
    const target = this.products.find((p) => p.id !== product.id && p.code.trim().toLowerCase() === replacementCode.toLowerCase());
    return target
      ? `El inventario se rebajará del código de reemplazo ${target.code} (${target.description}).`
      : `El código de reemplazo ${replacementCode} no existe; corrígelo en Productos antes de facturar.`;
  }

  resetLineEditor(): void {
    // Al terminar (o cancelar) la edición de una línea se vuelven a activar código y producto.
    this.editingLineId = null;
    this.lineEditorDiscount = 0;
    this.lineEditorBasePrice = 0;
    this.lineEditorForm = {
      code: '',
      productName: '',
      productId: null,
      quantity: 1,
      unitPrice: 0,
      total: 0
    };
    this.lineEditorMessage = '';
    this.closeProductSuggestions();
  }

  private recalcLineEditorTotal(): void {
    const qty = Number(this.lineEditorForm.quantity) || 0;
    this.lineEditorForm.total = qty * (Number(this.lineEditorForm.unitPrice) || 0);
  }

  /** Precio con el descuento de la línea aplicado (solo orden de venta). */
  private discountedPrice(price: number): number {
    const percent = this.saleOrder ? Math.min(Math.max(Number(this.lineEditorDiscount) || 0, 0), 99.99) : 0;
    return Math.round(price * (1 - percent / 100) * 100) / 100;
  }

  /** Al digitar el descuento, el Precio cambia al precio con descuento. */
  private applyLineEditorDiscount(): void {
    if (!this.saleOrder) return;
    if (!this.lineEditorBasePrice) this.lineEditorBasePrice = Number(this.lineEditorForm.unitPrice) || 0;
    this.lineEditorForm.unitPrice = this.discountedPrice(this.lineEditorBasePrice);
  }

  /** Orden de venta: Enter en Desc. % pasa a Precio (ya con el precio descontado). */
  focusLineEditorPrice(event: Event): void {
    event.preventDefault();
    const input = this.el.nativeElement.querySelector<HTMLInputElement>('input[name="lineEditorPrice"]');
    input?.focus();
    input?.select();
  }

  onLineEditorDiscountChange(): void {
    const value = Number(this.lineEditorDiscount);
    this.lineEditorDiscount = !Number.isFinite(value) || value < 0 ? 0 : value > 99.99 ? 99.99 : value;
    this.lineEditorMessage = '';
    this.applyLineEditorDiscount();
    this.limitLineEditorDiscount();
    this.recalcLineEditorTotal();
  }

  /** El descuento no puede dejar el precio por debajo del mínimo (E31) o del especial (E32 / proforma). */
  private limitLineEditorDiscount(): void {
    const product = this.getProductById(this.lineEditorForm.productId);
    const base = this.lineEditorBasePrice || Number(this.lineEditorForm.unitPrice) || 0;
    if (!this.saleOrder || !product || base <= 0 || !this.lineEditorDiscount) return;
    const floor = this.linePriceFloor(product, Number(this.lineEditorForm.quantity) || 0);
    if (Number(this.lineEditorForm.unitPrice) >= floor.price - 0.005) return;
    const maxPercent = Math.max(0, Math.floor((1 - floor.price / base) * 10000) / 100);
    this.lineEditorDiscount = maxPercent;
    this.applyLineEditorDiscount();
    this.lineEditorMessage = `Descuento máximo ${maxPercent.toFixed(2)} %: el precio no puede bajar del ${floor.label} (RD$${floor.price.toFixed(2)}).`;
  }

  /** Suma de los descuentos por artículo. */
  get invoiceDiscountTotal(): number {
    return Math.round(this.invoiceLines.reduce((sum, line) => sum + Number(line.discountAmount ?? 0), 0) * 100) / 100;
  }

  onLineEditorCodeChange(): void {
    this.lineEditorMessage = '';
    this.productSuggestionField = 'code';
    this.activeProductSuggestionIndex = 0;
    const input = this.lineEditorForm.code.trim();
    if (!input) {
      this.lineEditorForm.productId = null;
      this.lineEditorForm.productName = '';
      this.lineEditorForm.unitPrice = 0;
      this.recalcLineEditorTotal();
      return;
    }
    const product = this.products.find((p) => p.code.trim().toLowerCase() === input.toLowerCase());
    if (product) {
      this.applyProductSelection(product, false);
    } else {
      this.lineEditorForm.productId = null;
      this.lineEditorForm.productName = '';
      this.lineEditorForm.unitPrice = 0;
    }
    this.recalcLineEditorTotal();
  }

  onLineEditorProductChange(): void {
    this.lineEditorMessage = '';
    this.productSuggestionField = 'name';
    this.activeProductSuggestionIndex = 0;
    const input = this.lineEditorForm.productName.trim();
    if (!input) {
      this.lineEditorForm.productId = null;
      this.lineEditorForm.code = '';
      this.lineEditorForm.unitPrice = 0;
      this.recalcLineEditorTotal();
      return;
    }
    const product = this.products.find((p) => {
      const byDesc = this.getProductFullDescription(p).toLowerCase() === input.toLowerCase();
      const byCode = p.code.trim().toLowerCase() === input.toLowerCase();
      return byDesc || byCode;
    });
    if (product) {
      this.applyProductSelection(product, false);
    } else {
      this.lineEditorForm.productId = null;
      this.lineEditorForm.code = '';
      this.lineEditorForm.unitPrice = 0;
    }
    this.recalcLineEditorTotal();
  }

  /** Venta rápida tipo supermercado: al leer el código se agrega el producto con cantidad 1. Lo decide cada vendedor en su equipo. */
  quickScanMode = this.readQuickScanMode();

  toggleQuickScanMode(): void {
    this.quickScanMode = !this.quickScanMode;
    try { localStorage.setItem('saltor.ventaRapida', this.quickScanMode ? '1' : '0'); } catch { /* sin almacenamiento */ }
    this.invoiceMessage = this.quickScanMode
      ? 'Venta rápida activa: lea el código y el producto se agrega con cantidad 1.'
      : 'Venta rápida apagada: código, cantidad y precio como siempre.';
    this.resetLineEditor();
    setTimeout(() => this.focusLineEditorCode());
  }

  private readQuickScanMode(): boolean {
    try { return localStorage.getItem('saltor.ventaRapida') === '1'; } catch { return false; }
  }

  /** Agrega 1 del producto leído; si ya está en la factura, le suma 1 a esa línea. */
  private quickAddScannedProduct(): boolean {
    const code = this.lineEditorForm.code.trim().toLowerCase();
    const product = this.products.find((p) => p.code.trim().toLowerCase() === code)
      ?? this.products.find((p) => (p.replacementCode ?? '').trim().toLowerCase() === code && !!code);
    if (!product) return false;
    this.closeProductSuggestions();
    if (product.status === 'Inactivo') {
      this.lineEditorMessage = `El producto "${product.description}" está inactivo y no se puede facturar.`;
      this.focusLineEditorCode();
      return true;
    }

    const existing = this.invoiceLines.find((line) => line.productId === product.id);
    this.lineEditorForm = { code: product.code, productName: this.getProductFullDescription(product), productId: product.id, quantity: 1, unitPrice: 0, total: 0 };
    if (existing) {
      this.editingLineId = existing.id;
      this.lineEditorForm.quantity = existing.quantity + 1;
    }
    this.applyProductPriceForQuantity(product);
    this.recalcLineEditorTotal();
    const added = this.saveEditorLineToInvoice();
    if (added) {
      this.editingLineId = null;
      this.invoiceMessage = existing
        ? `${product.description}: ${existing.quantity + 1} unidades.`
        : `${product.description} agregado.`;
    } else {
      this.editingLineId = null;
    }
    setTimeout(() => this.focusLineEditorCode());
    return true;
  }

  onLineEditorCodeEnter(event: Event): void {
    event.preventDefault();
    if (this.quickScanMode && this.editingLineId === null && this.lineEditorForm.code.trim() && this.quickAddScannedProduct()) return;
    if (!this.lineEditorForm.code.trim()) {
      this.closeProductSuggestions();
      this.focusLineEditorProductName();
      return;
    }
    const selected = this.selectActiveProductSuggestion();
    if (selected === 'selected') {
      this.focusLineEditorQuantity();
      return;
    }
    if (selected === 'inactive') return;
    this.lineEditorMessage = `El codigo "${this.lineEditorForm.code.trim()}" no existe. Verifica el codigo e intenta de nuevo.`;
    this.focusLineEditorCode();
  }

  onLineEditorProductEnter(event: Event): void {
    event.preventDefault();
    const selected = this.selectActiveProductSuggestion();
    if (selected === 'selected') {
      this.focusLineEditorQuantity();
      return;
    }
    if (selected === 'inactive') return;
    if (!this.lineEditorForm.productName.trim()) {
      this.lineEditorMessage = 'El campo Producto es obligatorio.';
    } else {
      this.lineEditorMessage = `No existe un producto llamado "${this.lineEditorForm.productName.trim()}". Selecciona uno de la lista.`;
    }
    this.focusLineEditorProductName();
  }

  onLineEditorSuggestionKeydown(event: Event): void {
    if (!(event instanceof KeyboardEvent)) return;
    const suggestions = this.productSuggestions;
    if (event.key === 'Enter') return;
    if (event.key === 'Escape') {
      this.closeProductSuggestions();
      return;
    }
    if (!suggestions.length || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return;

    event.preventDefault();
    const direction = event.key === 'ArrowDown' ? 1 : -1;
    this.activeProductSuggestionIndex =
      (this.activeProductSuggestionIndex + direction + suggestions.length) % suggestions.length;
    // Con la lista larga, mantener a la vista la fila elegida con las flechas.
    window.setTimeout(() => document.querySelector('.product-suggestion--active')?.scrollIntoView({ block: 'nearest' }));
  }

  onLineEditorFieldFocus(field: 'code' | 'name'): void {
    this.productSuggestionField = field;
    this.activeProductSuggestionIndex = 0;
  }

  onLineEditorFieldBlur(): void {
    window.setTimeout(() => {
      const activeElement = this.el.nativeElement.ownerDocument.activeElement;
      const isProductSearchField = activeElement instanceof HTMLInputElement
        && ['lineEditorCode', 'lineEditorProduct'].includes(activeElement.name);
      if (!isProductSearchField) {
        this.closeProductSuggestions();
      }
    }, 120);
  }

  /** Clic en un producto de la lista: se carga y el cursor pasa a Cantidad (igual que con Enter). */
  selectProductSuggestion(product: ProductRecord): void {
    if (this.applyProductSelection(product)) this.focusLineEditorQuantity();
  }

  private selectActiveProductSuggestion(): 'selected' | 'inactive' | null {
    const product = this.productSuggestions[this.activeProductSuggestionIndex];
    if (product) {
      return this.applyProductSelection(product) ? 'selected' : 'inactive';
    }
    return null;
  }

  private applyProductSelection(product: ProductRecord, closeSuggestions = true): boolean {
    if (product.status === 'Inactivo') {
      this.lineEditorForm.productId = null;
      this.lineEditorForm.productName = this.getProductFullDescription(product);
      this.lineEditorForm.code = product.code;
      this.lineEditorForm.unitPrice = 0;
      this.recalcLineEditorTotal();
      this.lineEditorMessage = `El producto "${product.description}" está inactivo y no se puede facturar.`;
      if (closeSuggestions) this.closeProductSuggestions();
      return false;
    }

    this.lineEditorForm.productId = product.id;
    this.lineEditorForm.productName = this.getProductFullDescription(product);
    this.lineEditorForm.code = product.code;
    this.applyProductPriceForQuantity(product);
    this.lineEditorMessage = '';
    this.recalcLineEditorTotal();
    if (closeSuggestions) {
      this.closeProductSuggestions();
    }
    return true;
  }

  private applyProductPriceForQuantity(product: ProductRecord): void {
    const quantity = Number(this.lineEditorForm.quantity) || 0;
    const appliesWholesale = product.wholesaleEnabled
      && product.minimumWholesaleQuantity > 0
      && quantity >= product.minimumWholesaleQuantity
      && product.wholesalePrice > 0;
    const price = appliesWholesale ? product.wholesalePrice : product.salePrice;
    this.lineEditorForm.unitPrice = this.getInvoiceUnitPrice(product, price);
    this.lineEditorBasePrice = this.lineEditorForm.unitPrice;
    if (this.saleOrder && this.lineEditorDiscount) this.applyLineEditorDiscount();
  }

  getProductFullDescription(product: ProductRecord): string {
    return [product.description, product.brand, product.type, product.size]
      .filter((value): value is string => Boolean(value?.trim()))
      .join(' ');
  }

  onNcfTypeChange(): void {
    this.invoiceLines = this.invoiceLines.map((line) => {
      const product = this.getProductById(line.productId);
      if (!product) return line;

      const taxRate = this.getInvoiceTaxRate(product);
      const usesWholesalePrice = product.wholesaleEnabled
        && product.minimumWholesaleQuantity > 0
        && line.quantity >= product.minimumWholesaleQuantity
        && product.wholesalePrice > 0;
      const normalPrice = usesWholesalePrice ? product.wholesalePrice : product.salePrice;
      const price = this.isSpecialRegimeInvoice
        ? this.getInvoiceUnitPrice(product, line.unitPrice, line.taxRate)
        : normalPrice;
      const lineTotal = line.quantity * price;
      return { ...line, unitPrice: price, taxRate, taxAmount: 0, lineTotal };
    });

    const selectedProduct = this.getProductById(this.lineEditorForm.productId);
    if (selectedProduct) {
      this.applyProductPriceForQuantity(selectedProduct);
      this.recalcLineEditorTotal();
    }
  }

  private get isSpecialRegimeInvoice(): boolean {
    const ncfType = this.invoiceForm.ncfType.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    return /^44(?:\s|-|$)/.test(ncfType) || ncfType.includes('regimen especial');
  }

  private getInvoiceTaxRate(product: ProductRecord): number {
    return this.isSpecialRegimeInvoice || product.exemptItbis ? 0 : product.taxValue;
  }

  /** Comprobante de crédito fiscal (E31): el precio no puede bajar del precio mínimo. */
  private get isFiscalCreditSale(): boolean {
    return this.invoiceForm.ncfType.match(/(?:^|\D)(31|32|33|34|41|43|44|45|46)(?:\D|$)/)?.[1] === '31';
  }

  /**
   * Precio más bajo permitido para una línea:
   * - venta al por mayor (cantidad suficiente): precio por mayor;
   * - E31 (crédito fiscal): precio mínimo;
   * - E32 o proforma E332: precio especial (si el producto no tiene, su precio mínimo).
   */
  private linePriceFloor(product: ProductRecord, quantity: number): { price: number; label: string; wholesale: boolean } {
    const wholesale = product.wholesaleEnabled && product.minimumWholesaleQuantity > 0 && product.wholesalePrice > 0 && quantity >= product.minimumWholesaleQuantity;
    if (wholesale) return { price: this.getInvoiceUnitPrice(product, product.wholesalePrice), label: 'precio por mayor', wholesale };
    if (this.isFiscalCreditSale) return { price: this.getInvoiceUnitPrice(product, Number(product.minimumPrice || 0)), label: 'precio mínimo (crédito fiscal E31)', wholesale };
    const special = Number(product.specialPrice) > 0 ? Number(product.specialPrice) : Number(product.minimumPrice || 0);
    return { price: this.getInvoiceUnitPrice(product, special), label: 'precio especial (consumo E32 / proforma)', wholesale };
  }

  private getInvoiceUnitPrice(product: ProductRecord, price: number, currentTaxRate?: number): number {
    if (!this.isSpecialRegimeInvoice || product.exemptItbis) return price;
    const taxRate = currentTaxRate ?? product.taxValue;
    return taxRate > 0 ? price / (1 + (taxRate / 100)) : price;
  }

  private closeProductSuggestions(): void {
    this.productSuggestionField = null;
    this.activeProductSuggestionIndex = 0;
  }

  private focusLineEditorProductName(): void {
    const productNameInput = this.el.nativeElement.querySelector<HTMLInputElement>('input[name="lineEditorProduct"]');
    productNameInput?.focus();
  }

  private focusLineEditorCode(): void {
    const codeInput = this.el.nativeElement.querySelector<HTMLInputElement>('input[name="lineEditorCode"]');
    codeInput?.focus();
    codeInput?.select();
  }

  private focusLineEditorQuantity(): void {
    // Después de que la pantalla se actualiza (cierra la lista), para que el foco no se quede en el campo de búsqueda.
    window.setTimeout(() => {
      this.closeProductSuggestions();
      const quantityInput = this.el.nativeElement.querySelector<HTMLInputElement>('input[name="lineEditorQuantity"]');
      quantityInput?.focus();
      quantityInput?.select();
    });
  }

  onLineEditorQtyChange(): void {
    const qty = Number(this.lineEditorForm.quantity);
    this.lineEditorForm.quantity = isNaN(qty) ? 0 : qty;
    if (this.lineEditorForm.quantity <= 0) {
      this.lineEditorMessage = 'La cantidad debe ser mayor que cero.';
    } else {
      this.lineEditorMessage = '';
    }
    const product = this.getProductById(this.lineEditorForm.productId);
    if (product && this.lineEditorForm.quantity > 0) {
      this.applyProductPriceForQuantity(product);
    }
    this.recalcLineEditorTotal();
  }

  onLineEditorPriceChange(): void {
    const price = Number(this.lineEditorForm.unitPrice);
    this.lineEditorForm.unitPrice = isNaN(price) || price < 0 ? 0 : price;
    // Orden de venta: si cambian el precio a mano, el % de descuento se recalcula sobre el precio original.
    if (this.saleOrder) {
      if (!this.lineEditorBasePrice) this.lineEditorBasePrice = this.lineEditorForm.unitPrice;
      const base = this.lineEditorBasePrice;
      this.lineEditorDiscount = base > 0 && this.lineEditorForm.unitPrice < base
        ? Math.round((1 - this.lineEditorForm.unitPrice / base) * 10000) / 100
        : 0;
    }
    this.recalcLineEditorTotal();
  }

  onEditorPriceEnter(event: Event): void {
    event.preventDefault();
    if (!this.saveEditorLineToInvoice()) return;
    if (!this.editingLineId) {
      const root = this.el.nativeElement;
      const firstCode = root.querySelector<HTMLInputElement>('input[name="lineEditorCode"]');
      if (firstCode) {
        firstCode.focus();
        try {
          firstCode.select();
        } catch {}
      }
    }
  }

  editInvoiceLine(lineId: number): void {
    if (this.lineEditorIsEditing) return;
    const line = this.invoiceLines.find((l) => l.id === lineId);
    if (!line) return;
    const product = this.getProductById(line.productId);
    this.editingLineId = lineId;
    this.lineEditorForm = {
      code: product?.code ?? '',
      productName: product?.description ?? line.description,
      productId: line.productId,
      quantity: line.quantity,
      unitPrice: line.unitPrice,
      total: line.quantity * line.unitPrice
    };
    this.lineEditorDiscount = Number(line.discountPercent ?? 0);
    this.lineEditorBasePrice = Number(line.originalPrice ?? line.unitPrice);
    // Al editar una línea solo se cambian cantidad y precio: foco en cantidad con su valor seleccionado.
    this.closeProductSuggestions();
    window.setTimeout(() => {
      const quantityInput = this.el.nativeElement.querySelector<HTMLInputElement>('input[name="lineEditorQuantity"]');
      quantityInput?.focus();
      quantityInput?.select();
    });
  }

  cancelEditLine(): void {
    this.resetLineEditor();
  }

  saveEditorLineToInvoice(): boolean {
    const product = this.getProductById(this.lineEditorForm.productId);
    if (!product || !this.lineEditorForm.productName.trim()) {
      this.lineEditorMessage = 'El campo Producto es obligatorio. Selecciona un producto de la lista antes de agregar la linea.';
      if (this.lineEditorForm.code.trim()) {
        this.focusLineEditorCode();
      } else {
        this.focusLineEditorProductName();
      }
      return false;
    }
    if (product.status === 'Inactivo') {
      this.lineEditorMessage = `El producto "${product.description}" está inactivo y no se puede facturar.`;
      return false;
    }

    const qty = Number(this.lineEditorForm.quantity) || 0;
    // Orden de venta: Precio ya trae el descuento; el precio resultante debe cumplir las mismas condiciones.
    const price = Number(this.lineEditorForm.unitPrice) || 0;
    const basePrice = this.saleOrder && this.lineEditorBasePrice > price ? this.lineEditorBasePrice : price;
    const discountPercent = basePrice > price ? Math.round((1 - price / basePrice) * 10000) / 100 : 0;
    if (qty <= 0 || price <= 0) {
      this.lineEditorMessage = 'Ingresa cantidad y precio mayores a 0 antes de agregar la linea.';
      return false;
    }
    if (qty < product.minimumSaleQuantity) {
      this.lineEditorMessage = `La cantidad minima de venta de ${product.description} es ${product.minimumSaleQuantity}.`;
      return false;
    }
    const floor = this.linePriceFloor(product, qty);
    const isWholesaleSale = floor.wholesale;
    const minimumAllowedPrice = floor.price;
    const minimumAllowedCost = this.getInvoiceUnitPrice(product, product.cost);
    if (price <= minimumAllowedCost || price < minimumAllowedPrice - 0.005) {
      this.lineEditorMessage = isWholesaleSale
        ? `La venta al por mayor requiere un precio minimo de RD$${minimumAllowedPrice.toFixed(2)}.`
        : price <= minimumAllowedCost
          ? `El precio${discountPercent ? ' con descuento' : ''} no puede ser igual o menor al costo.`
          : `El precio${discountPercent ? ' con descuento' : ''} no puede ser menor al ${floor.label}: RD$${minimumAllowedPrice.toFixed(2)}.`;
      return false;
    }
    const discountFields = this.saleOrder
      ? { discountPercent, discountAmount: Math.round(qty * (basePrice - price) * 100) / 100, originalPrice: basePrice }
      : {};
    const description = this.getProductFullDescription(product);
    const taxRate = this.getInvoiceTaxRate(product);
    const lineTotal = qty * price;
    const taxAmount = taxRate > 0 ? lineTotal - (lineTotal / (1 + (taxRate / 100))) : 0;

    if (this.editingLineId !== null) {
      const lineId = this.editingLineId;
      this.invoiceLines = this.invoiceLines.map((line) => {
        if (line.id !== lineId) return line;
        return {
          ...line,
          productId: this.lineEditorForm.productId,
          description,
          quantity: qty,
          unitPrice: price,
          taxRate,
          taxAmount,
          lineTotal,
          ...discountFields
        };
      });
      this.invoiceMessage = `Linea #${lineId} actualizada.`;
      // Listo para el siguiente producto: foco en el código.
      window.setTimeout(() => this.focusLineEditorCode());
    } else {
      const newLine: InvoiceLine = {
        id: this.nextInvoiceLineId++,
        productId: this.lineEditorForm.productId,
        description,
        quantity: qty,
        unitPrice: price,
        taxRate,
        taxAmount,
        lineTotal,
        ...discountFields
      };
      this.invoiceLines = [...this.invoiceLines, newLine];
      this.invoiceMessage = `Linea #${newLine.id} agregada.`;
    }
    this.resetLineEditor();
    return true;
  }

  startNewInvoice(): void {
    this.selectedClient = null;
    this.savedAsProforma = false;
    this.invoiceForm = {
      customerId: null,
      customerName: '',
      rnc: '',
      invoiceNumber: '',
      invoiceDate: new Date().toISOString().slice(0, 10),
      ncfType: this.defaultInvoiceNcfType,
      ncf: '',
      paymentMethod: 'Contado',
      notes: '',
      customerPhone: '',
      customerEmail: '',
      customerAddress: '',
      customerCity: ''
    };
    this.paymentMethodCode = 1;
    this.invoiceLines = [];
    this.savedInvoice = null;
    this.editingExistingInvoiceId = null;
    this.nextInvoiceLineId = 1;
    this.editingLineId = null;
    this.invoiceMessage = 'Completa la informacion y agrega productos para generar la factura.';
    this.resetLineEditor();
    this.closeProductSuggestions();
  }

  private pendingQuotationCodes: string[] | null = null;
  private pendingQuotationRnc = '';

  /** Termina de enlazar la cotización restaurada cuando ya cargaron clientes, productos y catálogo RNC. */
  private resolveQuotationDraftLinks(): void {
    const codes = this.pendingQuotationCodes;
    if (!codes) return;
    this.pendingQuotationCodes = null;
    this.invoiceLines = this.invoiceLines.map((line, index) => {
      if (line.productId) return line;
      const code = (codes[index] ?? '').toLowerCase();
      const product = code ? this.products.find((item) => item.code.trim().toLowerCase() === code) : undefined;
      return product ? { ...line, productId: product.id } : line;
    });
    const rnc = this.pendingQuotationRnc;
    this.pendingQuotationRnc = '';
    if (rnc && this.invoiceForm.rnc.trim() === rnc) {
      const client = this.findClientByRnc(rnc);
      if (client) { this.invoiceForm.customerId = client.id; this.isRncInvalid = false; this.applyNcfTypeByRnc(client); }
      else if (this.findRncRecord(rnc)) { this.isRncInvalid = false; this.applyNcfTypeByRnc(null); }
    }
  }

  private restoreQuotationDraft(): void {
    const rawDraft = sessionStorage.getItem('saltor.quotationInvoiceDraft');
    if (!rawDraft) return;
    sessionStorage.removeItem('saltor.quotationInvoiceDraft');
    try {
      const quotation = JSON.parse(rawDraft) as {
        number: string; date: string; customer: string; rnc: string; phone: string; email: string; address: string; notes: string;
        lines: { code: string; description: string; quantity: number; price: number; itbis: number; discountPercent?: number; discountAmount?: number; originalPrice?: number | null }[];
      };
      if (this.saleOrder) this.quotationNumber = quotation.number;
      const client = quotation.rnc?.trim() ? this.findClientByRnc(quotation.rnc) : undefined;
      this.pendingQuotationCodes = quotation.lines.map((line) => String(line.code ?? '').trim());
      this.pendingQuotationRnc = String(quotation.rnc ?? '').trim();
      this.invoiceForm = {
        ...this.invoiceForm,
        customerId: client?.id ?? null,
        customerName: quotation.customer,
        rnc: quotation.rnc,
        invoiceDate: quotation.date || this.invoiceForm.invoiceDate,
        notes: [quotation.notes, `Generada desde cotización ${quotation.number}.`].filter(Boolean).join(' '),
        customerPhone: quotation.phone,
        customerEmail: quotation.email,
        customerAddress: quotation.address
      };
      this.invoiceLines = quotation.lines.map((line, index) => {
        const product = this.products.find((item) => item.code.trim().toLowerCase() === line.code.trim().toLowerCase());
        const taxRate = Number(line.itbis) || 0;
        // El precio de la cotización ya incluye ITBIS (igual que la orden de venta).
        const unitPrice = Number(line.price);
        const lineTotal = Number(line.quantity) * unitPrice;
        // El descuento por línea de la cotización pasa igual a la orden de venta.
        const discount = this.saleOrder && Number(line.discountPercent) > 0
          ? { discountPercent: Number(line.discountPercent), discountAmount: Number(line.discountAmount || 0), originalPrice: Number(line.originalPrice || unitPrice) }
          : {};
        return { id: index + 1, productId: product?.id ?? null, description: line.description, quantity: Number(line.quantity), unitPrice, taxRate, taxAmount: taxRate ? lineTotal - (lineTotal / (1 + taxRate / 100)) : 0, lineTotal, ...discount };
      });
      this.nextInvoiceLineId = this.invoiceLines.length + 1;
      this.invoiceMessage = `Factura preparada desde la cotización ${quotation.number}.`;
    } catch {
      this.invoiceMessage = 'No se pudieron transferir los datos de la cotización.';
    }
  }

  private get invoiceHasData(): boolean {
    if (this.invoiceLines.length > 0) return true;
    if (this.invoiceForm.invoiceNumber) return true;
    if (this.invoiceForm.customerName || this.invoiceForm.rnc) return true;
    if (this.invoiceForm.notes) return true;
    if (this.lineEditorForm.code || this.lineEditorForm.productName) return true;
    return false;
  }

  requestClearInvoice(): void {
    if (this.invoiceHasData) {
      this.isClearConfirmationVisible = true;
      this.invoiceMessage = 'Confirma si deseas limpiar la factura actual.';
      return;
    }
    this.clearInvoice();
  }

  cancelInvoiceClear(): void {
    this.isClearConfirmationVisible = false;
    this.invoiceMessage = 'La factura no fue limpiada.';
  }

  confirmInvoiceClear(): void {
    this.clearInvoice();
  }

  clearInvoice(silent = false): void {
    this.isClearConfirmationVisible = false;
    this.sourceOrderId = null;
    this.selectedClient = null as any;
    this.savedAsProforma = false;
    this.invoiceForm = {
      customerId: null,
      customerName: '',
      rnc: '',
      invoiceNumber: '',
      invoiceDate: new Date().toISOString().slice(0, 10),
      ncfType: this.defaultInvoiceNcfType,
      ncf: '',
      paymentMethod: 'Contado',
      notes: '',
      customerPhone: '',
      customerEmail: '',
      customerAddress: '',
      customerCity: ''
    };
    this.paymentMethodCode = 1;
    this.invoiceLines = [];
    this.savedInvoice = null;
    this.editingExistingInvoiceId = null;
    this.nextInvoiceLineId = 1;
    this.editingLineId = null;
    this.invoiceMessage = silent ? '' : 'Factura limpiada. Completa la informacion y agrega productos para generar la factura.';
    this.lineEditorMessage = '';
    this.resetLineEditor();
    this.closeProductSuggestions();
    this.focusRncField();
  }

  private populateCustomerFields(client: ClientRecord): void {
    this.invoiceForm.customerId = client.id;
    this.invoiceForm.customerName = client.fullName;
    this.invoiceForm.rnc = this.clientFiscalDocument(client) || (this.invoiceForm.rnc.trim() === String(client.documentNumber ?? '').trim() ? this.invoiceForm.rnc : '');
    this.invoiceForm.customerPhone = client.phone ?? '';
    this.invoiceForm.customerEmail = client.email ?? '';
    this.invoiceForm.customerAddress = client.address ?? '';
    this.invoiceForm.customerCity = client.city ?? '';
  }

  private populateCustomerFromRncRecord(record: RncRecord): void {
    this.invoiceForm.customerId = null;
    this.invoiceForm.customerName = record.legalName?.trim() ? record.legalName : record.tradeName; // Razón social
    this.invoiceForm.rnc = record.rnc;
    this.invoiceForm.customerPhone = record.phone ?? '';
    this.invoiceForm.customerEmail = record.email ?? '';
    this.invoiceForm.customerAddress = record.address ?? '';
    this.invoiceForm.customerCity = '';
  }

  private clearCustomerFields(): void {
    this.invoiceForm.customerId = null;
    this.invoiceForm.customerPhone = '';
    this.invoiceForm.customerEmail = '';
    this.invoiceForm.customerAddress = '';
    this.invoiceForm.customerCity = '';
  }

  onInvoiceRncChange(): void {
    const rnc = this.invoiceForm.rnc.trim();
    if (!rnc) {
      this.isRncInvalid = false;
      this.clearCustomerFields();
      this.applyNcfTypeByRnc(null);
      this.invoiceMessage = 'Completa la informacion y agrega productos para generar la factura.';
      return;
    }
    const exactClient = this.findClientByRnc(rnc);
    if (exactClient) {
      this.isRncInvalid = false;
      this.populateCustomerFields(exactClient);
      this.applyNcfTypeByRnc(exactClient);
      this.invoiceMessage = `Cliente registrado: ${exactClient.fullName} (RNC ${exactClient.documentNumber}).`;
      return;
    }
    const exactRnc = this.findRncRecord(rnc);
    if (exactRnc) {
      this.isRncInvalid = false;
      this.populateCustomerFromRncRecord(exactRnc);
      this.applyNcfTypeByRnc(null);
      this.invoiceMessage = `RNC registrado: ${exactRnc.legalName} (${exactRnc.rnc}).`;
      return;
    }
    this.isRncInvalid = true;
    this.clearCustomerFields();
    this.invoiceMessage = 'RNC invalido. Debe estar registrado en Clientes o en el catalogo RNC.';
  }

  onInvoiceCustomerNameChange(): void {
    this.customerSuggestOpen = true;
    this.activeCustomerIndex = 0;
    const input = this.invoiceForm.customerName.trim();
    if (!input) {
      this.clearCustomerFields();
      this.applyNcfTypeByRnc(null);
      this.invoiceMessage = 'Completa la informacion y agrega productos para generar la factura.';
      return;
    }
    const exact = this.clients.find((c) => {
      const byName = c.fullName.trim().toLowerCase() === input.toLowerCase();
      const byDoc = c.documentNumber.trim().toLowerCase() === input.toLowerCase();
      return byName || byDoc;
    });
    if (exact) {
      this.populateCustomerFields(exact);
      this.applyNcfTypeByRnc(exact);
      this.invoiceMessage = `Cliente seleccionado: ${exact.fullName}${exact.documentType === 'RNC' ? ` (RNC ${exact.documentNumber})` : ''}.`;
      return;
    }
    const firstMatch =
      this.clients.find((c) => {
        const byName = c.fullName.toLowerCase().includes(input.toLowerCase());
        const byDoc = c.documentNumber.toLowerCase().includes(input.toLowerCase());
        const byCompany = (c.companyName ?? '').toLowerCase().includes(input.toLowerCase());
        return byName || byDoc || byCompany;
      }) ?? null;
    if (firstMatch) {
      this.invoiceMessage = `Coincidencia parcial: presiona Enter para cargar a "${firstMatch.fullName}".`;
      this.invoiceForm.customerId = null;
      this.applyNcfTypeByRnc(null);
      return;
    }
    this.invoiceForm.customerId = null;
    this.applyNcfTypeByRnc(null);
    this.invoiceMessage = `Cliente libre: "${input}" (no registrado). Puedes continuar facturando.`;
  }

  async onInvoiceRncEnter(event: Event): Promise<void> {
    event.preventDefault();
    this.onInvoiceRncChange();
    if (this.isRncInvalid) {
      try {
        const result = await this.rncService.lookup(this.invoiceForm.rnc);
        const record: RncRecord = {
          id: 0, rnc: result.rnc, legalName: result.legalName, tradeName: result.tradeName,
          category: result.category, address: result.address, phone: result.phone, email: result.email,
          dgiiStatus: result.dgiiStatus, syncStatus: 'Sincronizado', lastCheck: new Date().toISOString()
        };
        this.data.rncRecords = [record, ...this.data.rncRecords.filter((item) => item.rnc !== record.rnc)];
        this.populateCustomerFromRncRecord(record);
        this.isRncInvalid = false;
        this.applyNcfTypeByRnc(null);
        this.invoiceMessage = `RNC consultado en Megaplus: ${record.legalName}.`;
      } catch (error) {
        this.invoiceMessage = error instanceof Error ? error.message : 'No se pudo consultar el RNC.';
        this.focusRncField();
        return;
      }
    }
    this.focusNextField(event);
  }

  onInvoiceCustomerBlur(): void {
    window.setTimeout(() => this.customerSuggestOpen = false, 150);
    if (this.invoiceForm.customerName.trim()) return;
    this.invoiceForm.customerId = null;
    this.invoiceForm.customerName = 'CLIENTE CONTADO';
    this.clearCustomerFields();
    this.applyNcfTypeByRnc(null);
    this.invoiceMessage = 'Cliente asignado como CLIENTE CONTADO.';
  }

  onInvoiceCustomerEnter(event: Event): void {
    event.preventDefault();
    const input = this.invoiceForm.customerName.trim();
    // Enter sin escribir nada: cliente de contado (igual que Cotización).
    if (!input) {
      this.customerSuggestOpen = false;
      this.onInvoiceCustomerBlur();
      this.focusNextField(event);
      return;
    }
    // Lista abierta: se toma el cliente marcado con las flechas (o el primero).
    const list = this.customerSuggestOpen ? this.filteredCustomerClients : [];
    const highlighted = list[this.activeCustomerIndex] ?? list[0];
    if (highlighted) {
      this.chooseCustomer(highlighted);
      this.focusNextField(event);
      return;
    }
    this.customerSuggestOpen = false;
    if (input) {
      const exact = this.clients.find((c) => {
        const byName = c.fullName.trim().toLowerCase() === input.toLowerCase();
        const byDoc = c.documentNumber.trim().toLowerCase() === input.toLowerCase();
        return byName || byDoc;
      });
      const match = exact ?? this.filteredCustomerClients[0] ?? null;
      if (match) {
        this.populateCustomerFields(match);
        this.invoiceForm.customerName = match.fullName;
        this.applyNcfTypeByRnc(match);
        this.invoiceMessage = `Cliente seleccionado con Enter: ${match.fullName}.`;
      } else {
        this.applyNcfTypeByRnc(null);
      }
    } else {
      this.applyNcfTypeByRnc(null);
    }
    this.focusNextField(event);
  }

  addInvoiceLine(): void {
    this.invoiceLines = [...this.invoiceLines, this.createEmptyInvoiceLine()];
  }

  removeInvoiceLine(lineId: number): void {
    // Mientras se edita una línea no se puede tocar el detalle: primero se termina o cancela la edición.
    if (this.lineEditorIsEditing) return;
    this.invoiceLines = this.invoiceLines.filter((line) => line.id !== lineId);
  }

  onInvoiceProductChange(line: InvoiceLine, productIdValue: string): void {
    const productId = productIdValue ? Number(productIdValue) : null;
    const product = productId ? this.products.find((p) => p.id === productId) : undefined;
    const taxRate = product ? this.getInvoiceTaxRate(product) : 0;
    const unitPrice = product ? this.getInvoiceUnitPrice(product, product.salePrice) : 0;
    const description = product ? this.getProductFullDescription(product) : '';

    this.updateInvoiceLine(line.id, {
      productId,
      description,
      unitPrice,
      taxRate
    });
  }

  onInvoiceLineChange(lineId: number, patch: Partial<Pick<InvoiceLine, 'quantity' | 'unitPrice'>>): void {
    this.updateInvoiceLine(lineId, patch);
  }

  /** Venta a crédito: condición "Credito" o forma de pago 4. */
  get isCreditSale(): boolean {
    return this.invoiceForm.paymentMethod === 'Credito' || Number(this.paymentMethodCode) === 4;
  }

  /** Mantiene sincronizadas la condición y la forma de pago 4 (venta a crédito). */
  onInvoiceConditionChange(): void {
    if (this.invoiceForm.paymentMethod === 'Credito') {
      this.paymentMethodCode = 4;
    } else if (Number(this.paymentMethodCode) === 4) {
      this.paymentMethodCode = 1;
    }
    this.applyNcfTypeByRnc(this.selectedClient);
  }

  onInvoicePaymentMethodChange(): void {
    if (Number(this.paymentMethodCode) === 4) {
      this.invoiceForm.paymentMethod = 'Credito';
    } else if (this.invoiceForm.paymentMethod === 'Credito') {
      this.invoiceForm.paymentMethod = 'Contado';
    }
    this.applyNcfTypeByRnc(this.selectedClient);
  }

  /**
   * Antes de una venta a crédito avisa si el cliente tiene facturas vencidas o
   * pasaría su límite.  Devuelve false si el usuario decide no continuar.
   */
  private async confirmCreditSale(client: ClientRecord): Promise<boolean> {
    let pending: Awaited<ReturnType<ReceivablesService['getInvoices']>> = [];
    try {
      pending = await this.receivablesService.getInvoices({ clientId: client.id });
    } catch {
      return true; // si no se puede consultar, no se bloquea la venta
    }
    if (this.editingExistingInvoiceId) {
      pending = pending.filter((invoice) => invoice.id !== this.editingExistingInvoiceId);
    }
    const money = (v: number) => new Intl.NumberFormat('es-DO', { style: 'currency', currency: 'DOP' }).format(v || 0);
    const balance = pending.reduce((t, i) => t + i.balance, 0);
    const overdue = pending.filter((i) => i.daysOverdue > 0);
    const overdueAmount = overdue.reduce((t, i) => t + i.balance, 0);
    const newBalance = balance + this.invoiceGrandTotal;
    const overLimit = client.creditLimit > 0 && newBalance > client.creditLimit;
    if (!overdue.length && !overLimit) return true;

    const reasons: string[] = [];
    if (overdue.length) reasons.push(`Tiene ${overdue.length} factura${overdue.length === 1 ? '' : 's'} vencida${overdue.length === 1 ? '' : 's'} por ${money(overdueAmount)}.`);
    if (overLimit) reasons.push(`Con esta factura su saldo sería ${money(newBalance)} y su límite de crédito es ${money(client.creditLimit)}.`);
    const result = await Swal.fire({
      icon: 'warning',
      title: `Crédito de ${client.fullName}`,
      html: reasons.map((r) => `<p style="margin:6px 0">${r}</p>`).join('') + `<p style="margin:10px 0 0"><b>Saldo actual: ${money(balance)}</b></p>`,
      showCancelButton: true,
      confirmButtonText: 'Facturar de todas formas',
      cancelButtonText: 'Cancelar',
      confirmButtonColor: '#b42318'
    });
    return result.isConfirmed;
  }

  async saveInvoice(): Promise<void> {
    if (this.isSavingInvoice || this.isDocumentReadOnly) return;
    const editing = this.editingExistingInvoiceId !== null;
    if (!this.perms.ensure(this.saleOrder ? (editing ? 'ordenes.editar' : 'ordenes.crear') : (editing ? 'facturas.editar' : 'facturas.crear'))) return;
    if (this.invoiceSaved) {
      this.invoiceMessage = `La factura ${this.savedInvoice?.numero_factura} ya fue guardada. Usa Enviar a DGII, Imprimir o Limpiar para continuar.`;
      return;
    }
    const rnc = this.invoiceForm.rnc.trim();
    let customerName = this.invoiceForm.customerName.trim();

    if (!customerName) {
      this.onInvoiceCustomerBlur();
      customerName = this.invoiceForm.customerName;
    }

    // El RNC se vuelve a validar abajo (Clientes, catálogo RNC o consulta en línea), aunque antes se marcara inválido.

    let matchedClient: ClientRecord | undefined;
    if (rnc) {
      matchedClient = this.findClientByRnc(rnc);
      let rncRecord = this.findRncRecord(rnc);
      if (!matchedClient && !rncRecord && [9, 11].includes(rnc.replace(/\D/g, '').length)) {
        // RNC que no está en Clientes ni en el catálogo local (p. ej. consultado en la cotización): se consulta en línea.
        try {
          const result = await this.rncService.lookup(rnc);
          rncRecord = { id: 0, rnc: result.rnc, legalName: result.legalName, tradeName: result.tradeName, category: result.category, address: result.address, phone: result.phone, email: result.email, dgiiStatus: result.dgiiStatus, syncStatus: 'Sincronizado', lastCheck: new Date().toISOString() };
          this.data.rncRecords = [rncRecord, ...this.data.rncRecords.filter((item) => item.rnc !== rncRecord!.rnc)];
          this.isRncInvalid = false;
        } catch { /* sigue la validación normal */ }
      }
      if (!matchedClient && !rncRecord) {
        this.isRncInvalid = true;
        this.invoiceMessage = 'RNC invalido. Registra el RNC en Clientes o en el catalogo RNC antes de guardar.';
        this.focusRncField();
        return;
      }
      if (!matchedClient && rncRecord) {
        this.populateCustomerFromRncRecord(rncRecord);
        customerName = this.invoiceForm.customerName.trim();
      }
    }

    if (!matchedClient && customerName) {
      matchedClient = this.clients.find((c) => {
        const byName = c.fullName.trim().toLowerCase() === customerName.toLowerCase();
        const byDoc = c.documentNumber.trim().toLowerCase() === customerName.toLowerCase();
        return byName || byDoc;
      });
    }

    if (matchedClient) {
      this.populateCustomerFields(matchedClient);
    } else {
      this.invoiceForm.customerId = null;
      if (!customerName) {
        this.invoiceMessage = 'Indica el nombre del cliente antes de guardar la factura.';
        return;
      }
    }

    const hasValidLine = this.invoiceLines.some((line) => line.productId && line.quantity > 0);
    if (!hasValidLine) {
      this.invoiceMessage = 'Agrega al menos un producto con cantidad mayor a 0.';
      return;
    }

    const inactiveLine = this.invoiceLines.find((line) => {
      const product = this.getProductById(line.productId);
      return !product || product.status === 'Inactivo';
    });
    if (inactiveLine) {
      this.invoiceMessage = `No se puede facturar porque el producto "${inactiveLine.description}" está inactivo o ya no está disponible.`;
      return;
    }

    this.invoiceForm.customerName = customerName;

    // Si se digitó el RNC al final, el comprobante pudo cambiar (E32 → E31): se revisan otra vez
    // los precios de todas las líneas contra el mínimo (E31) o el especial (E32 / proforma).
    // La factura de una orden de venta no vuelve a validar precios (se validaron al crear la orden).
    const belowFloor = (!this.saleOrder && this.sourceOrderId ? [] : this.invoiceLines).map((line) => {
      const product = this.getProductById(line.productId);
      if (!product) return null;
      const floor = this.linePriceFloor(product, Number(line.quantity) || 0);
      return Number(line.unitPrice) < floor.price - 0.005 ? { line, floor } : null;
    }).filter((item): item is { line: InvoiceLine; floor: { price: number; label: string; wholesale: boolean } } => !!item);
    if (belowFloor.length) {
      const detail = belowFloor.slice(0, 3).map(({ line, floor }) => `#${line.id} ${line.description} (RD$${Number(line.unitPrice).toFixed(2)}; ${floor.label}: RD$${floor.price.toFixed(2)})`).join('; ');
      this.invoiceMessage = `No se puede guardar: ${belowFloor.length} línea(s) con precio por debajo del permitido para este comprobante. ${detail}${belowFloor.length > 3 ? '…' : ''}. Corrige el precio o el descuento.`;
      return;
    }

    // Una orden de venta es un documento comercial, no un cobro. Se guarda
    // directamente y la impresión queda disponible como acción posterior.
    if (this.saleOrder) {
      await this.confirmInvoiceSave();
      return;
    }

    if (this.isCreditSale) {
      if (!matchedClient) {
        this.invoiceMessage = 'Las ventas a crédito requieren un cliente registrado en Clientes.';
        return;
      }
      this.invoiceForm.paymentMethod = 'Credito';
      this.paymentMethodCode = 4;
      if (!(await this.confirmCreditSale(matchedClient))) {
        this.invoiceMessage = 'Venta a crédito cancelada.';
        return;
      }
      // Una venta a crédito no se cobra al facturar: se guarda sin pedir el monto pagado.
      this.paymentReceived = 0;
      this.isPaymentConfirmationVisible = true;
      await this.confirmInvoiceSave();
      return;
    }

    // Cobro en caja: no se confirma el pago aquí; la cajera cobra e imprime.
    if (this.isCashierMode) {
      this.paymentReceived = 0;
      this.isPaymentConfirmationVisible = true;
      await this.confirmInvoiceSave();
      return;
    }

    this.paymentReceived = this.invoiceGrandTotal;
    this.isPaymentConfirmationVisible = true;
  }

  cancelInvoicePaymentConfirmation(): void {
    if (this.isSavingInvoice) return;
    this.isPaymentConfirmationVisible = false;
  }

  get paymentChange(): number {
    return Math.max(0, Number(this.paymentReceived || 0) - this.invoiceGrandTotal);
  }

  get paymentShortfall(): number {
    return Math.max(0, this.invoiceGrandTotal - Number(this.paymentReceived || 0));
  }

  get isPaymentSufficient(): boolean {
    return Number.isFinite(Number(this.paymentReceived)) && Number(this.paymentReceived) >= this.invoiceGrandTotal;
  }

  async confirmInvoiceSave(): Promise<void> {
    if (this.isSavingInvoice || (!this.saleOrder && !this.isPaymentConfirmationVisible)) return;
    // Preserve the selected document type while async data loads finish.
    const selectedNcfType = this.invoiceForm.ncfType;
    const usesFiscalNcf = !this.saleOrder && this.hasValidInvoiceRnc;
    // Proforma (E332): empresa con proforma activa, sin RNC válido y forma de pago distinta a tarjeta de crédito (3).
    const isProformaInvoice = !this.saleOrder && this.proformaEnabled && !usesFiscalNcf && !this.isCreditCardPayment;
    const storedNcfType = this.saleOrder
      ? this.toStoredNcfType(this.invoiceForm.ncfType)
      : usesFiscalNcf ? this.toStoredNcfType(selectedNcfType) : isProformaInvoice ? 'E332' : 'E32';
    const requiresEcfProcessing = !this.saleOrder;
    const isCashierSale = this.isCashierMode;
    const paid = Number(this.paymentReceived);
    if (!this.saleOrder && !isCashierSale && !this.isCreditSale && (!Number.isFinite(paid) || paid < this.invoiceGrandTotal)) {
      this.invoiceMessage = 'El monto pagado debe ser igual o mayor que el valor de la factura.';
      return;
    }

    // Una línea sin producto del catálogo no se guarda en el detalle; si se dejara pasar,
    // el total del documento quedaría mayor que la suma de sus líneas. Se bloquea el guardado.
    const linesWithoutProduct = this.invoiceLines.filter((line) => !line.productId && Number(line.quantity) > 0);
    if (linesWithoutProduct.length) {
      const names = linesWithoutProduct.map((line) => line.description || 'sin descripción').join(', ');
      this.invoiceMessage = `No se puede guardar: ${linesWithoutProduct.length === 1 ? 'el producto' : 'los productos'} "${names}" no ${linesWithoutProduct.length === 1 ? 'está registrado' : 'están registrados'} en el catálogo. Quítalo y agrégalo de nuevo buscándolo por código o descripción.`;
      this.isPaymentConfirmationVisible = false;
      return;
    }

    this.isPaymentConfirmationVisible = false;

    if (!this.saleOrder && !this.invoiceForm.ncf && !isCashierSale && !isProformaInvoice) {
      const sequence = this.ncfSequences
        .filter((s) => s.status === 'Activa' && s.ncfType === this.invoiceForm.ncfType && s.total > 0)
        .find((s) => s.used < s.total);
      if (sequence) {
        const prefix = (sequence.rangeStart.match(/^[A-Za-z]+/) ?? [sequence.series])[0];
        const numericPart = sequence.rangeStart.replace(/^[A-Za-z]+/, '');
        const startNum = Number(numericPart) || 0;
        const nextNcfNum = startNum + sequence.used;
        const newNcf = `${prefix}${String(nextNcfNum).padStart(numericPart.length, '0')}`;
        this.invoiceForm.ncf = newNcf;
        sequence.used = Math.min(sequence.total, sequence.used + 1);
        const alertThreshold = Math.max(1, Math.floor(sequence.total * ((sequence.alertPercent ?? 80) / 100)));
        sequence.alert = sequence.used >= alertThreshold;
      } else {
        this.invoiceForm.ncf = `PENDIENTE-${Date.now().toString().slice(-6)}`;
      }
    }

    this.isSavingInvoice = true;
    try {
      const savedLines = this.invoiceLines.filter((line) => line.productId && line.quantity > 0);
      const invoiceData = {
        quotationNumber: this.saleOrder ? this.quotationNumber : undefined,
        // Factura de una orden escaneada: los precios ya se validaron en la orden.
        salesOrderId: !this.saleOrder && !this.editingExistingInvoiceId ? this.sourceOrderId : null,
        customerId: this.invoiceForm.customerId,
        customerName: this.invoiceForm.customerName.trim(),
        rnc: this.invoiceForm.rnc.trim(),
        customerPhone: this.invoiceForm.customerPhone,
        customerEmail: this.invoiceForm.customerEmail,
        customerAddress: this.invoiceForm.customerAddress,
        customerCity: this.invoiceForm.customerCity,
        invoiceDate: this.invoiceForm.invoiceDate,
        ncfType: storedNcfType,
        ncf: this.invoiceForm.ncf,
        paymentMethod: this.invoiceForm.paymentMethod,
        paymentMethodCode: this.paymentMethodCode,
        notes: this.invoiceForm.notes,
        // Totales calculados con las mismas líneas que se guardan en el detalle.
        subtotal: savedLines.reduce((sum, line) => sum + (line.lineTotal - line.taxAmount), 0),
        taxTotal: savedLines.reduce((sum, line) => sum + line.taxAmount, 0),
        grandTotal: savedLines.reduce((sum, line) => sum + line.lineTotal, 0),
        lines: savedLines.map((line) => ({ ...line, productCode: this.getInvoiceProductCode(line.productId) }))
      };
      const savedInvoice = this.saleOrder
        ? this.editingExistingInvoiceId
          ? await this.salesOrdersService.updateOrder(this.editingExistingInvoiceId, invoiceData)
          : await this.salesOrdersService.createOrder(invoiceData)
        : this.editingExistingInvoiceId
          ? await this.invoicesService.updateInvoice(this.editingExistingInvoiceId, invoiceData)
          : await this.invoicesService.createInvoice(invoiceData);
      this.invoiceForm.invoiceNumber = savedInvoice.numero_factura;
      if (!this.saleOrder && !this.editingExistingInvoiceId && this.sourceOrderId) {
        const orderId = this.sourceOrderId;
        this.sourceOrderId = null;
        try { await this.salesOrdersService.linkInvoice(savedInvoice.id, orderId); }
        catch (linkError) {
          void Swal.fire({ icon: 'warning', title: 'Factura guardada', text: `No se pudo anotar la factura en la orden de venta: ${this.formatSupabaseError(linkError, '')}` });
        }
      }
      if (!this.saleOrder && !this.editingExistingInvoiceId) this.invoiceCompleted.emit(savedInvoice.numero_factura);
      if (!this.saleOrder) {
        this.savedAsProforma = isProformaInvoice;
        this.invoiceForm.ncfType = usesFiscalNcf ? this.getNcfOptionByStoredType(storedNcfType) : this.consumerNcfType;
      }
      this.savedInvoice = { ...savedInvoice, dgii_estado: 'No enviado' };
      await this.loadProducts();
      if (this.saleOrder) {
        // La orden no se imprime al guardar (se imprime desde Consulta). Si la empresa tiene
        // "orden de venta con volante", al guardar sale solo el volante con el código de barras.
        const number = savedInvoice.numero_factura;
        const edited = !!this.editingExistingInvoiceId;
        if (this.orderSlipMode) {
          try { await this.orderSlip.print(savedInvoice.id); }
          catch (printError) { void Swal.fire({ icon: 'warning', title: `Orden ${number} guardada`, text: `No se pudo imprimir el volante: ${this.formatSupabaseError(printError, '')}` }); }
        }
        this.clearInvoice(true);
        this.invoiceMessage = edited
          ? `Orden de venta ${number} actualizada. Para imprimirla, búsquela en Consulta.`
          : `Orden de venta ${number} guardada. Para imprimirla, búsquela en Consulta.`;
        void Swal.fire({ icon: 'success', title: `Orden ${number} ${edited ? 'actualizada' : 'guardada'}`, timer: 1600, showConfirmButton: false, toast: true, position: 'top-end' });
        return;
      }
      if (isCashierSale) {
        const number = savedInvoice.numero_factura;
        const edited = !!this.editingExistingInvoiceId;
        this.clearInvoice(true);
        this.invoiceMessage = edited
          ? `Factura ${number} actualizada. Sigue pendiente de cobro en caja.`
          : `Factura ${number} enviada a caja. La cajera la cobra e imprime en Caja → Cobro de facturas.`;
        void Swal.fire({ icon: 'success', title: `Factura ${number} enviada a caja`, timer: 1800, showConfirmButton: false, toast: true, position: 'top-end' });
        return;
      }
      if (requiresEcfProcessing) {
        this.invoiceMessage = isProformaInvoice
          ? `Factura ${savedInvoice.numero_factura} guardada. Firmando factura...`
          : `Factura ${savedInvoice.numero_factura} guardada. Enviando a DGII...`;
        await this.sendInvoiceToDgii(true);
      } else if (this.isConsumerInvoiceType(selectedNcfType) && !this.isCreditSale) {
        this.invoiceMessage = `Factura ${savedInvoice.numero_factura} cobrada. Imprimiendo...`;
        await this.printInvoice();
      } else {
        this.invoiceMessage = this.editingExistingInvoiceId
          ? `Factura ${savedInvoice.numero_factura} actualizada correctamente y marcada como No enviado.`
          : `Factura ${savedInvoice.numero_factura} guardada correctamente y marcada como No enviado.`;
      }
    } catch (error) {
      this.invoiceMessage = this.formatSupabaseError(error, this.saleOrder ? 'No se pudo guardar la orden de venta.' : 'No se pudo guardar la factura.');
    } finally {
      this.isSavingInvoice = false;
    }
  }

  async editSavedInvoice(invoiceId: number): Promise<void> {
    if (this.billingReadOnly && !this.saleOrder) { this.invoiceMessage = 'En esta empresa Facturación es solo de consulta: las facturas no se pueden editar aquí.'; return; }
    try {
      const invoice = this.saleOrder
        ? await this.salesOrdersService.getOrderForEditing(invoiceId)
        : await this.invoicesService.getInvoiceForEditing(invoiceId);
      this.loadInvoiceForEditing(invoice);
      this.isViewingOrder = false;
      this.billingTab = 'create';
    } catch (error) {
      this.invoiceMessage = this.formatSupabaseError(error, 'No se pudo cargar la factura para editar.');
      this.billingTab = 'create';
    }
  }

  async viewSavedOrder(orderId: number): Promise<void> {
    try {
      const order = await this.salesOrdersService.getOrderForEditing(orderId);
      this.loadInvoiceForEditing(order);
      this.isViewingOrder = true;
      this.savedInvoice = { id: order.id, numero_factura: order.number, dgii_estado: 'No enviado' };
      this.billingTab = 'create';
      this.invoiceMessage = `Consultando la orden de venta ${order.number}.`;
    } catch (error) {
      this.invoiceMessage = this.formatSupabaseError(error, 'No se pudo cargar la orden para consulta.');
    }
  }

  /** Sale de la consulta de una orden: deja el formulario listo para una orden nueva. */
  closeOrderView(goToConsultation = false): void {
    if (!this.isViewingOrder) { if (goToConsultation) this.billingTab = 'consultation'; return; }
    this.isViewingOrder = false;
    this.clearInvoice(true);
    this.billingTab = goToConsultation ? 'consultation' : 'create';
    if (!goToConsultation) this.focusRncField();
  }

  /** Pestañas Nueva / Consulta: si se estaba consultando una orden, se libera el formulario. */
  selectBillingTab(tab: 'create' | 'consultation'): void {
    if (tab === 'create' && this.billingReadOnly && !this.saleOrder) return;
    if (this.isViewingOrder) { this.closeOrderView(tab === 'consultation'); return; }
    this.billingTab = tab;
  }

  /** Consulta → Imprimir: imprime la orden sin sacarla de la consulta. */
  async printSavedOrder(orderId: number): Promise<void> {
    try { await this.invoicePrint.printSalesOrder(orderId); }
    catch (error) { this.invoiceMessage = error instanceof Error ? error.message : 'No se pudo imprimir la orden de venta.'; }
  }

  async resendInvoiceToDgii(invoiceId: number): Promise<void> {
    try {
      const invoice = await this.invoicesService.getInvoiceForEditing(invoiceId);
      this.loadInvoiceForEditing(invoice);
      this.savedInvoice = {
        id: invoice.id,
        numero_factura: invoice.number,
        dgii_estado: 'No enviado',
        dgii_track_id: invoice.dgiiTrackId || null,
        dgii_codigo_respuesta: invoice.dgiiCode || null,
        dgii_mensaje_respuesta: invoice.dgiiMessage || null,
        dgii_enviado_en: invoice.dgiiSentAt || null
      };
      this.billingTab = 'create';
      this.requestSendInvoiceToDgii();
    } catch (error) {
      this.invoiceMessage = this.formatSupabaseError(error, 'No se pudo preparar la factura para reenviar a DGII.');
      this.billingTab = 'create';
    }
  }

  private loadInvoiceForEditing(invoice: EditableInvoiceData): void {
    this.selectedClient = null;
    this.invoiceForm = {
      customerId: invoice.customerId,
      customerName: invoice.customerName,
      rnc: invoice.rnc,
      invoiceNumber: invoice.number,
      invoiceDate: invoice.invoiceDate,
      ncfType: this.saleOrder ? this.getNcfOptionByStoredType(invoice.ncfType) : this.consumerNcfType,
      ncf: invoice.ncf,
      paymentMethod: invoice.paymentMethod,
      notes: invoice.notes,
      customerPhone: invoice.customerPhone,
      customerEmail: invoice.customerEmail,
      customerAddress: invoice.customerAddress,
      customerCity: invoice.customerCity
    };
    this.paymentMethodCode = invoice.paymentMethodCode;
    this.invoiceLines = invoice.lines.map((line, index) => ({ ...line, id: index + 1 }));
    this.nextInvoiceLineId = this.invoiceLines.length + 1;
    this.editingExistingInvoiceId = invoice.id;
    this.savedAsProforma = /(?:^|\D)332(?:\D|$)/.test(invoice.ncfType);
    this.isViewingOrder = false;
    this.savedInvoice = null;
    this.editingLineId = null;
    this.resetLineEditor();
    this.invoiceMessage = `Editando ${this.documentName.toLowerCase()} ${invoice.number}. Guarda los cambios para actualizarla.`;
  }

  /** El escáner leyó el volante: carga esa orden como factura nueva (se puede editar antes de guardar). */
  async loadScannedOrder(): Promise<void> {
    const code = this.scannedOrderCode.trim();
    if (!code || this.isLoadingScannedOrder) return;
    if (this.invoiceSaved || this.isEditingExistingInvoice || this.invoiceLines.some((line) => line.productId)) {
      const answer = await Swal.fire({ icon: 'question', title: 'Cargar la orden', text: 'Se reemplaza lo que hay en la factura actual por la orden escaneada.', showCancelButton: true, confirmButtonText: 'Cargar orden', cancelButtonText: 'Cancelar' });
      if (!answer.isConfirmed) { this.scannedOrderCode = ''; return; }
      this.clearInvoice(true);
    }
    this.isLoadingScannedOrder = true;
    try {
      const order = await this.salesOrdersService.findOrderByNumber(code);
      if (!order) { this.invoiceMessage = `No se encontró la orden de venta ${code}.`; return; }
      if (order.estado === 'Anulada') { this.invoiceMessage = `La orden ${order.numero_orden} está anulada.`; return; }
      if (order.numero_factura) { this.invoiceMessage = `La orden ${order.numero_orden} ya fue facturada en la factura ${order.numero_factura}.`; return; }
      await this.prepareInvoiceFromOrder(order.id);
    } catch (error) {
      this.invoiceMessage = this.formatSupabaseError(error, 'No se pudo cargar la orden escaneada.');
    } finally {
      this.scannedOrderCode = '';
      this.isLoadingScannedOrder = false;
    }
  }

  /** Orden de venta de la que sale la factura nueva (se vincula al guardarla). */
  private sourceOrderId: number | null = null;

  private async prepareInvoiceFromOrder(orderId: number): Promise<void> {
    try {
      const order = await this.salesOrdersService.getOrderForEditing(orderId);
      this.loadInvoiceForEditing(order);
      this.sourceOrderId = orderId;
      // Orden con RNC (9 dígitos) o cédula (11): la factura sale como crédito fiscal (E31).
      const documentDigits = String(order.rnc ?? '').replace(/\D/g, '');
      if (documentDigits.length === 9 || documentDigits.length === 11) {
        const fiscalType = this.availableNcfTypes.find((type) => this.isNcfCode(type, '31')) ?? this.getNcfOptionBySeriesOrCode('31');
        if (fiscalType) this.invoiceForm.ncfType = fiscalType;
      }
      this.editingExistingInvoiceId = null;
      this.savedInvoice = null;
      this.invoiceForm.invoiceNumber = '';
      this.invoiceForm.ncf = '';
      this.invoiceMessage = `Factura nueva preparada con los datos de la orden ${order.number}.`;
    } catch (error) {
      this.invoiceMessage = this.formatSupabaseError(error, 'No se pudo cargar la orden para facturar.');
    }
  }

  requestSendInvoiceToDgii(): void {
    if (!this.savedInvoice || this.isSendingDgii || !this.canSendToDgii) return;
    this.isDgiiSendConfirmationVisible = true;
  }

  cancelSendInvoiceToDgii(): void {
    this.isDgiiSendConfirmationVisible = false;
  }

  confirmSendInvoiceToDgii(): void {
    this.isDgiiSendConfirmationVisible = false;
    void this.sendInvoiceToDgii(true);
  }

  private async sendInvoiceToDgii(printAfterSend = false): Promise<void> {
    if (!this.savedInvoice || this.isSendingDgii) return;
    this.isSendingDgii = true;
    this.dgiiDialog = 'processing';
    this.dgiiDialogMessage = this.isProforma ? 'Firmando factura...' : 'Enviando la factura a la cola...';
    try {
      const result = await this.ecfService.sendInvoice(this.savedInvoice.id);
      this.applyOperationResult(result);
      // Firmada o ya en la cola: la ventana se cierra sola. Si hubo error se queda abierta para leerlo.
      const dialogState = this.dgiiDialog as string | null;
      if (dialogState && dialogState !== 'error') this.autoCloseDgiiDialog();
    } catch (error) {
      this.invoiceMessage = this.formatSupabaseError(error, 'No se pudo enviar la factura a DGII.');
      this.dgiiDialog = 'error';
      this.dgiiDialogMessage = this.invoiceMessage;
    } finally {
      this.isSendingDgii = false;
    }
    // Al generar la factura siempre se imprime, aunque no haya entrado a la cola o el NCF siga pendiente.
    if (printAfterSend) {
      const pendingMessage = this.dgiiDialog === 'error' ? this.invoiceMessage : '';
      try { await this.printInvoice(); }
      catch (error) { this.invoiceMessage = this.formatSupabaseError(error, 'La factura se guardó, pero no se pudo imprimir.'); }
      if (pendingMessage) this.invoiceMessage = `Factura impresa. DGII pendiente: ${pendingMessage}`;
    }
  }

  private applyOperationResult(result: InvoiceRow): void {
    if (!this.savedInvoice) return;
    this.savedInvoice = { ...this.savedInvoice, ...result };
    this.invoiceForm.ncf = result.ncf ?? this.invoiceForm.ncf;
    this.invoiceMessage = result.dgii_mensaje_respuesta ?? result.dgii_estado ?? '';
    if (this.dgiiDialog) {
      this.dgiiDialog = ['Preparando envío', 'En cola', 'Enviando DGII', 'En proceso DGII'].includes(result.dgii_estado ?? '')
        ? 'processing' : ['Aceptado', 'Aceptado condicional', 'Firmada'].includes(result.dgii_estado ?? '') ? 'success' : 'error';
      this.dgiiDialogMessage = this.invoiceMessage;
    }
  }

  closeDgiiDialog(): void {
    if (this.dgiiDialogTimer) { clearTimeout(this.dgiiDialogTimer); this.dgiiDialogTimer = null; }
    this.dgiiDialog = null;
  }

  private dgiiDialogTimer: ReturnType<typeof setTimeout> | null = null;

  /** Deja ver el resultado un momento y cierra la ventana sin tener que pulsar OK. */
  private autoCloseDgiiDialog(): void {
    if (this.dgiiDialogTimer) clearTimeout(this.dgiiDialogTimer);
    this.dgiiDialogTimer = setTimeout(() => {
      this.dgiiDialogTimer = null;
      if (this.dgiiDialog !== 'error') this.dgiiDialog = null;
    }, 1200);
  }

  async printInvoice(): Promise<void> {
    if (!this.savedInvoice) return;

    const savedInvoiceId = this.savedInvoice.id;

    // Orden de venta: formato según el papel de la empresa (media carta o térmica 80 mm).
    if (this.saleOrder) {
      try { await this.invoicePrint.printSalesOrder(savedInvoiceId); }
      catch (error) { this.invoiceMessage = error instanceof Error ? error.message : 'No se pudo imprimir la orden de venta.'; }
      return;
    }

    // Media carta: formato en columnas (factura igual que Caja y Consulta; orden de venta sin datos fiscales ni QR).
    if (await this.invoicePrint.isHalfLetter()) {
      const halfLetterSession = await this.auth.restoreSession();
      const halfLetterSeller = halfLetterSession?.fullName ?? this.data.userName;
      try {
        if (this.saleOrder) await this.invoicePrint.printSalesOrder(savedInvoiceId, halfLetterSeller, true);
        else await this.invoicePrint.print(savedInvoiceId, halfLetterSeller, true);
      } catch (error) {
        this.invoiceMessage = error instanceof Error ? error.message : 'No se pudo imprimir la factura.';
        return;
      }
      this.clearInvoice(true);
      return;
    }

    const isAcceptedByDgii = this.dgiiStatus === 'Aceptado';
    const documentTitle = this.saleOrder
      ? 'Orden de venta'
      : this.isProforma ? 'Factura FACTURA' : isAcceptedByDgii ? 'Factura electrónica' : 'Factura de consumo final';
    const session = await this.auth.restoreSession();
    const seller = session?.fullName ?? this.data.userName;
    const company = (await this.companiesService.getCompanies()).find((item) => item.id === session?.companyId) ?? this.data.companies[0];
    const printDetail = this.saleOrder
      ? await this.salesOrdersService.getOrderForEditing(savedInvoiceId)
      : await this.invoicesService.getInvoiceForEditing(savedInvoiceId);
    const fiscalCodes = await this.createFiscalCodes(
      printDetail.qrLink || `${this.savedInvoice.numero_factura}|${this.invoiceForm.ncf}|${this.invoiceGrandTotal.toFixed(2)}`,
      this.savedInvoice.numero_factura
    );
    const escape = (value: string | number | null | undefined): string => String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
    const money = (value: number): string => value.toLocaleString('es-DO', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const lines = this.invoiceLines.map((line) => {
      const priceWithoutTax = line.taxRate > 0 ? line.unitPrice / (1 + (line.taxRate / 100)) : line.unitPrice;
      return `<tr><td>${escape(this.getInvoiceProductCode(line.productId))} &nbsp; ${escape(line.quantity)} x ${money(priceWithoutTax)}<br><b>${escape(line.description)}</b></td><td>${money(line.taxAmount)}</td><td>${money(line.lineTotal)}</td></tr>`;
    }).join('');
    const html = `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>${escape(documentTitle)} ${escape(this.savedInvoice.numero_factura)}</title><style>
      body{font-family:Arial,sans-serif;color:#111;margin:0}.head{text-align:center;padding-bottom:7px}.head .logo{display:block;max-width:42mm;max-height:22mm;margin:0 auto 4px;object-fit:contain}.company{font-size:15px;font-weight:800}.muted{font-size:11px}.receipt-type{border-top:1px dashed #111;border-bottom:1px dashed #111;margin:8px 0;padding:5px 0;text-align:center;font-size:12px;font-weight:800}.customer{margin:10px 0;line-height:1.5;font-size:11px}.document-data{margin:8px 0;font-size:11px;line-height:1.45}.document-data span{display:inline-block;min-width:76px}table{border-collapse:collapse;width:100%;margin-top:8px;table-layout:fixed}th{border-bottom:1px dashed #777;padding:4px 1px;text-align:left;font-size:10px}td{border:0;padding:3px 1px;text-align:left;font-size:10px;vertical-align:top}th:nth-child(1),td:nth-child(1){width:43%}th:nth-child(2),td:nth-child(2){width:19%;text-align:right}th:nth-child(3),td:nth-child(3){width:38%;text-align:right}small{font-size:10px}.total{margin-left:auto;margin-top:10px;width:100%;font-size:11px}.total div{display:flex;justify-content:space-between;padding:3px 0}.total strong{font-size:13px}.fiscal{border-top:1px dashed #111;margin-top:10px;padding-top:8px;text-align:center;font-size:9px}.fiscal img.qr{width:36mm;height:36mm;display:block;margin:0 auto 5px;image-rendering:pixelated;image-rendering:crisp-edges}.fiscal p{margin:3px 0}.barcode{margin-top:9mm;max-width:100%;height:auto}</style></head><body>
      <div class="head">${company?.logoUrl ? `<img class="logo" src="${escape(company.logoUrl)}" alt="">` : ''}<div class="company">${escape(company?.legalName || company?.tradeName || session?.companyName || this.data.companyName)}</div><div class="muted">RNC: ${escape(company?.rnc || 'N/D')}</div><div class="muted">${escape(company?.address || 'N/D')}</div><div class="muted">Tel.: ${escape(company?.phone || 'N/D')}</div></div>
      <div class="document-data"><div><span>No. Factura:</span>${escape(this.savedInvoice.numero_factura)}</div><div><span>Fecha:</span>${escape(this.invoiceForm.invoiceDate)}</div><div><span>e-NCF:</span>${escape(this.invoiceForm.ncf || 'N/A')}</div></div>
      <div class="receipt-type">${escape(this.receiptDocumentType(this.invoiceForm.ncfType || documentTitle))}</div>
      <div class="customer"><strong>Cliente:</strong> ${escape(this.invoiceForm.customerName)}<br><strong>RNC/Cédula:</strong> ${escape(this.invoiceForm.rnc || 'Consumidor final')}<br><strong>Dirección:</strong> ${escape(this.invoiceForm.customerAddress || 'N/D')}<br><strong>Teléfono:</strong> ${escape(this.invoiceForm.customerPhone || 'N/D')}<br><strong>Vendedor:</strong> ${escape(seller)}</div>
      <table><thead><tr><th>DESCRIPCIÓN</th><th>ITBIS</th><th>VALOR</th></tr></thead><tbody>${lines}</tbody></table>
      <div class="total"><div><span>Subtotal</span><span>${money(this.invoiceSubtotal)}</span></div><div><span>ITBIS</span><span>${money(this.invoiceTaxTotal)}</span></div><div><strong>Total</strong><strong>${money(this.invoiceGrandTotal)}</strong></div></div>
      <div class="fiscal">${fiscalCodes.qr ? `<img class="qr" src="${fiscalCodes.qr}" alt="Código QR">` : ''}<p><b>Código de seguridad:</b> ${escape(printDetail.securityCode || 'Pendiente')}</p><p><b>Fecha firma digital:</b> ${escape(printDetail.signatureDate || 'Pendiente')}</p>${fiscalCodes.barcode ? `<img class="barcode" src="${fiscalCodes.barcode}" alt="Código de barras"><p>${escape(this.savedInvoice.numero_factura)}</p>` : ''}</div>
      <script>window.onload=function(){window.print();};<\/script></body></html>`;
    const copies = await this.qzPrintService.invoiceCopies();
    const result = await this.qzPrintService.printHtml(html, `${documentTitle} ${this.savedInvoice.numero_factura}`, undefined, copies);
    if (result === 'unavailable') {
      this.invoiceMessage = 'No fue posible abrir la impresión. Permite las ventanas emergentes e intenta otra vez.';
      return;
    }
    this.clearInvoice(true);

    try {
      if (this.saleOrder) {
        await this.salesOrdersService.markOrderPrinted(savedInvoiceId);
      } else {
        await this.invoicesService.markInvoicePrinted(savedInvoiceId);
      }
    } catch {
      // Printing should remain available even if only the print timestamp could not be stored.
    }
  }

  updateInvoiceLine(lineId: number, patch: Partial<InvoiceLine>): void {
    this.invoiceLines = this.invoiceLines.map((line) => {
      if (line.id !== lineId) {
        return line;
      }

      const next = { ...line, ...patch };
      const lineTotal = next.quantity * next.unitPrice;
      const taxAmount = this.isSpecialRegimeInvoice || next.taxRate <= 0
        ? 0
        : lineTotal - (lineTotal / (1 + (next.taxRate / 100)));
      return { ...next, taxAmount, lineTotal };
    });
  }

  private createEmptyInvoiceLine(): InvoiceLine {
    return {
      id: this.nextInvoiceLineId++,
      productId: null,
      description: '',
      quantity: 1,
      unitPrice: 0,
      taxRate: 0,
      taxAmount: 0,
      lineTotal: 0
    };
  }

  private async loadProducts(): Promise<void> {
    try {
      const products = await this.productsService.getProducts();
      if (products.length) {
        this.data.products = products;
      }
    } catch {
      // Keeps the locally available products visible when the connection is unavailable.
    }
  }

  private async loadNcfTypes(): Promise<void> {
    try {
      const ncfTypes = await this.ncfTypesService.getTypes();
      if (!ncfTypes.length) return;

      this.data.ncfTypeList = ncfTypes;
      this.ncfTypes = this.toNcfOptions(ncfTypes);
      this.applyNcfTypeByRnc(this.selectedClient);
    } catch {
      // Uses the local catalog while Supabase is unavailable.
    }
  }

  private async loadRncRecords(): Promise<void> {
    try {
      const records = await this.rncService.getRecords();
      if (records.length) {
        this.data.rncRecords = records;
      }
    } catch {
      // Uses the local catalog while the connection is unavailable.
    }
  }

  private async loadClients(): Promise<void> {
    try {
      const clients = await this.clientsService.getClients();
      if (clients.length) {
        this.data.clients = clients;
      }
    } catch {
      // Uses the local catalog while the connection is unavailable.
    }
  }

  private async loadPaymentMethods(): Promise<void> {
    try {
      this.paymentMethods = await this.paymentMethodsService.getPaymentMethods();
    } catch {
      this.paymentMethods = [];
    }
  }

  private toNcfOptions(ncfTypes: NcfType[]): string[] {
    return ncfTypes
      .filter((type) => type.status === 'Activa')
      .sort((a, b) => a.code.localeCompare(b.code, 'es', { numeric: true }))
      .map((type) => `${type.code} - ${type.name}`);
  }

  private getNcfOptionBySeriesOrCode(seriesOrCode: string): string {
    const match = this.ncfTypes.find((opt) => {
      const normalized = opt.toLowerCase();
      const needle = seriesOrCode.toLowerCase().trim();
      return normalized.includes(` ${needle} -`) || normalized.startsWith(`${needle} -`) || normalized.includes(` - ${needle}`) || normalized.includes(needle);
    });
    return match ?? seriesOrCode;
  }

  private applyNcfTypeByRnc(client?: ClientRecord | null): void {
    if (!this.saleOrder) {
      if (this.hasValidInvoiceRnc) {
        const currentCode = this.invoiceForm.ncfType.match(/(?:^|\D)(31|32|33|34|41|43|44|45|46)(?:\D|$)/)?.[1];
        // Al pasar de consumidor final a un cliente con RNC, E31 es la
        // selección inicial. Una vez seleccionado, el usuario puede editarla.
        if (currentCode === '32' || !this.availableNcfTypes.includes(this.invoiceForm.ncfType)) {
          this.invoiceForm.ncfType = this.availableNcfTypes.find((type) => this.isNcfCode(type, '31'))
            ?? this.availableNcfTypes[0]
            ?? this.consumerNcfType;
        }
      } else {
        this.invoiceForm.ncfType = this.consumerNcfType;
      }
      return;
    }
    if (this.proformaEnabled && this.isCreditCardPayment) {
      this.invoiceForm.ncfType = this.consumerNcfType;
      return;
    }
    if (this.proformaEnabled && !this.hasValidInvoiceRnc) {
      this.invoiceForm.ncfType = this.defaultInvoiceNcfType;
      return;
    }

    const hasValidRnc = this.hasValidInvoiceRnc || (!this.proformaEnabled && !!client);

    if (hasValidRnc) {
      if (!this.availableNcfTypes.includes(this.invoiceForm.ncfType)) {
        this.invoiceForm.ncfType = this.availableNcfTypes.find((type) => this.isNcfCode(type, '31'))
          ?? this.availableNcfTypes[0]
          ?? '';
      }
      return;
    }
    this.invoiceForm.ncfType = this.availableNcfTypes.find((type) => this.isNcfCode(type, '32'))
      ?? this.getNcfOptionBySeriesOrCode(this.defaultNcfElectronic32);
  }

  get hasValidInvoiceRnc(): boolean {
    const rnc = this.invoiceForm.rnc.trim();
    return !!rnc && !!(this.findClientByRnc(rnc) ?? this.findRncRecord(rnc));
  }

  private isNcfCode(option: string, code: string): boolean {
    return option.trim().startsWith(`${code} -`);
  }

  displayNcfType(value: string): string {
    return value.replace(/^\s*(?:E)?\d{2,3}\s*-\s*/i, '').trim() || value;
  }

  private get defaultInvoiceNcfType(): string {
    return this.consumerNcfType;
  }

  private get proformaNcfType(): string { return '332 - Factura de Consumo'; }
  private get consumerNcfType(): string { return this.getNcfOptionBySeriesOrCode(this.defaultNcfElectronic32); }
  private get isCashPaymentMethod(): boolean { return Number(this.paymentMethodCode) === 1; }
  /** Tarjeta de crédito (forma de pago 3): nunca se guarda como proforma. */
  private get isCreditCardPayment(): boolean { return Number(this.paymentMethodCode) === 3; }

  private toStoredNcfType(value: string): string {
    const code = value.match(/332|\d{2}/)?.[0];
    return code ? `E${code}` : value.trim().toUpperCase();
  }

  private getNcfOptionByStoredType(value: string): string {
    const code = value.match(/332|\d{2}/)?.[0];
    if (code === '332' && this.proformaEnabled) return '332 - Factura de Consumo';
    return code
      ? this.ncfTypes.find((option) => this.isNcfCode(option, code)) ?? value
      : value;
  }

  /**
   * Cliente por su RNC o cédula (cualquier tipo de documento registrado). Se comparan solo los dígitos,
   * así "001-0079691-1" y "00100796911" son el mismo. Con RNC o cédula la factura es E31.
   */
  private findClientByRnc(rnc: string): ClientRecord | undefined {
    const value = rnc.trim().toLowerCase();
    const digits = value.replace(/\D/g, '');
    const fiscal = digits.length === 9 || digits.length === 11;
    return this.clients.find((client) => {
      const document = String(client.documentNumber ?? '').trim().toLowerCase();
      if (!document) return false;
      if (client.documentType === 'RNC' && document === value) return true;
      return fiscal && document.replace(/\D/g, '') === digits;
    });
  }

  private findRncRecord(rnc: string): RncRecord | undefined {
    const value = rnc.trim().toLowerCase();
    const digits = value.replace(/\D/g, '');
    return this.data.rncRecords.find((record) => record.rnc.trim().toLowerCase() === value || (digits.length >= 9 && record.rnc.replace(/\D/g, '') === digits));
  }

  private receiptDocumentType(value: string): string {
    const type = value.toLowerCase();
    if (type.includes('31') || type.includes('credito fiscal') || type.includes('crédito fiscal')) return 'Factura de Crédito Fiscal';
    if (type.includes('32') || type.includes('consumo')) return 'Factura de Consumo Electrónica';
    return value.replace(/^\s*\d{2}\s*-\s*/, '').trim() || 'Factura';
  }

  private async createFiscalCodes(qrValue: string, barcodeValue: string): Promise<{ qr: string; barcode: string }> {
    try {
      const canvas = document.createElement('canvas');
      const barcode = (JsBarcodeModule as any).default ?? JsBarcodeModule;
      barcode(canvas, barcodeValue, { format: 'CODE128', displayValue: false, margin: 0, width: 1.25, height: 42 });
      return {
        qr: await qrSvgDataUrl(qrValue),
        barcode: canvas.toDataURL('image/png')
      };
    } catch {
      return { qr: '', barcode: '' };
    }
  }

  private formatSupabaseError(error: unknown, fallback: string): string {
    if (error && typeof error === 'object' && 'message' in error) {
      return `${fallback} ${(error as { message?: string }).message ?? ''}`.trim();
    }
    return fallback;
  }
}
