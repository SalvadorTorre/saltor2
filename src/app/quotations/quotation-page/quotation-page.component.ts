import { Component, Input, OnInit, inject } from '@angular/core';
import { Router } from '@angular/router';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Quotation, QuotationLine, QuotationsService } from '../../core/services/quotations/quotations.service';
import { AppDataService } from '../../app-data.service';
import { ClientRecord, ProductRecord, RncRecord, UserRecord } from '../../app.models';
import { ClientsService } from '../../core/services/clients/clients.service';
import { ProductsService } from '../../core/services/products/products.service';
import { RncService } from '../../core/services/rnc/rnc.service';
import { UsersService } from '../../core/services/users/users.service';
import { QzPrintService } from '../../core/services/printing/qz-print.service';
import { AuthService } from '../../core/services/auth/auth.service';
import { CompanyPrintSettingsService } from '../../core/services/printing/company-print-settings.service';
import { CompaniesService } from '../../core/services/companies/companies.service';
import Swal from 'sweetalert2';

import { PermissionsService } from '../../core/services/permissions/permissions.service';
@Component({ selector: 'app-quotation-page', standalone: true, imports: [CommonModule, FormsModule], templateUrl: './quotation-page.component.html', styleUrls: ['./quotation-page.component.scss'] })
export class QuotationPageComponent implements OnInit {
  /** Accesos del usuario (Configuración › Usuarios › Accesos). */
  private readonly perms = inject(PermissionsService);
  @Input() transactionQuotation = false;
  private readonly router = inject(Router);
  tab: 'create' | 'consult' = 'create';
  editingId: number | null = null;
  isReadOnly = false;
  private _message = '';
  get message(): string { return this._message; }
  set message(value: string) {
    this._message = value;
    if (!value || !this.transactionQuotation) return;
    const isError = /no se pudo|inválid|incorrect|obligatori|completa|demasiados|no existe/i.test(value);
    void Swal.fire({ icon: isError ? 'error' : 'info', title: isError ? 'Información requerida' : 'Información', text: value, confirmButtonText: 'OK' });
  }
  quotes: Quotation[] = [];
  search = '';
  statusFilter = 'Todas';
  readonly statusFilters = ['Todas', 'Borrador', 'Facturada'];
  quoteStatus = 'Borrador';
  validityDays = 15;
  taxRate = 18;
  quotationUserCode = '';
  quotationUserName = '';
  private quotationUserLookupVersion = 0;
  isRncInvalid = false;
  editingLineIndex: number | null = null;
  lineEditor = { code: '', description: '', quantity: 1, price: 0, discount: 0, basePrice: 0 };
  lineEditorMessage = '';
  /** Configuración → Otros: columna Desc. % por línea (activa en Bella Real). */
  discountEnabled = false;
  productSuggestionField: 'code' | 'name' | null = null;
  activeProductSuggestionIndex = 0;
  quote = this.emptyQuote();
  constructor(
    private readonly quotations: QuotationsService,
    public readonly data: AppDataService,
    private readonly clientsService: ClientsService,
    private readonly productsService: ProductsService,
    private readonly rncService: RncService,
    private readonly usersService: UsersService,
    private readonly qzPrintService: QzPrintService,
    private readonly printSettings: CompanyPrintSettingsService,
    private readonly auth: AuthService,
    private readonly companiesService: CompaniesService
  ) {}
  ngOnInit(): void { void this.printSettings.getQuoteDiscount().then((enabled) => this.discountEnabled = enabled).catch(() => this.discountEnabled = false); void this.load(); void this.loadClients(); void this.loadProducts(); void this.loadRncRecords(); void this.loadUsers(); }
  emptyQuote() { return { number: '', date: new Date().toISOString().slice(0, 10), validUntil: '', customer: '', rnc: '', phone: '', email: '', address: '', notes: '', lines: [] as Omit<QuotationLine, 'total'>[] }; }
  get clients(): ClientRecord[] { return this.data.clients; }
  get products(): ProductRecord[] { return this.data.products; }
  get users(): UserRecord[] { return this.data.users; }
  get filteredRncClients(): ClientRecord[] { const value = this.quote.rnc.trim().toLowerCase(); return this.clients.filter((client) => !value || client.documentNumber.toLowerCase().includes(value)).slice(0, 50); }
  get filteredRncRecords(): RncRecord[] { const value = this.quote.rnc.trim().toLowerCase(); return value ? this.data.rncRecords.filter((record) => record.rnc.toLowerCase().includes(value)).slice(0, 50) : []; }
  /**
   * Búsqueda de clientes igual que la de productos: primero los que EMPIEZAN con lo digitado
   * (nombre, RNC/cédula o código); si no hay, los que lo CONTIENEN. Orden alfabético por nombre.
   */
  get filteredCustomerClients(): ClientRecord[] {
    const value = this.quote.customer.trim().toLocaleLowerCase();
    if (!value) return [];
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
  onQuoteCustomerFocus(): void { this.customerSuggestOpen = true; this.activeCustomerIndex = 0; }
  onQuoteCustomerBlur(): void { setTimeout(() => this.customerSuggestOpen = false, 150); }
  onQuoteCustomerKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter') return;
    if (event.key === 'Escape') { this.customerSuggestOpen = false; return; }
    const list = this.filteredCustomerClients;
    if (!list.length || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return;
    event.preventDefault();
    this.customerSuggestOpen = true;
    const direction = event.key === 'ArrowDown' ? 1 : -1;
    this.activeCustomerIndex = (this.activeCustomerIndex + direction + list.length) % list.length;
    this.scrollActiveCustomer();
  }
  selectCustomerSuggestion(client: ClientRecord): void {
    this.populateClient(client); this.isRncInvalid = false; this.customerSuggestOpen = false;
    this.focusEditorField('quotationAddress');
  }
  private scrollActiveCustomer(): void { setTimeout(() => document.querySelector('.customer-suggestion--active')?.scrollIntoView({ block: 'nearest' })); }
  get productSuggestions(): ProductRecord[] {
    const value = (this.productSuggestionField === 'code' ? this.lineEditor.code : this.lineEditor.description).trim().toLocaleLowerCase();
    if (!value) return [];
    if (this.editingLineIndex !== null) return [];
    const sortByDescription = (products: ProductRecord[]) => products
      .sort((a, b) => a.description.localeCompare(b.description, 'es', { sensitivity: 'base' }))
      .slice(0, 50);
    if (this.productSuggestionField === 'code') {
      // Igual que la orden de venta: todos los que empiezan con lo digitado, en orden de código (J01C, J02C… J10C).
      return this.products
        .filter((product) => product.code.trim().toLocaleLowerCase().startsWith(value))
        .sort((a, b) => a.code.trim().localeCompare(b.code.trim(), 'es', { numeric: true, sensitivity: 'base' }))
        .slice(0, 300);
    }
    const startsWith = this.products.filter((product) => this.getProductFullDescription(product).toLocaleLowerCase().startsWith(value));
    return sortByDescription(startsWith.length ? startsWith : this.products.filter((product) => this.getProductFullDescription(product).toLocaleLowerCase().includes(value)));
  }
  /** Producto elegido en el editor (por su código). */
  private get lineEditorProduct(): ProductRecord | undefined {
    const code = this.lineEditor.code.trim().toLowerCase();
    return code ? this.products.find((item) => item.code.trim().toLowerCase() === code) : undefined;
  }
  /** Mínimo = precio_minimo del producto; Especial = el precio especial del producto, o su precio mínimo si no tiene (igual que la orden de venta). */
  /** Con RNC (crédito fiscal E31) el piso es el precio mínimo; sin RNC (E32 / proforma), el precio especial. */
  private get isFiscalCreditQuote(): boolean { return !!this.quote.rnc.trim() && !this.isRncInvalid; }
  private priceFloor(product: ProductRecord, quantity: number): { price: number; label: string; wholesale: boolean } {
    const wholesale = product.wholesaleEnabled && product.minimumWholesaleQuantity > 0 && product.wholesalePrice > 0 && quantity >= product.minimumWholesaleQuantity;
    if (wholesale) return { price: Number(product.wholesalePrice) || 0, label: 'precio por mayor', wholesale };
    if (this.isFiscalCreditQuote) return { price: Number(product.minimumPrice) || 0, label: 'precio mínimo (crédito fiscal E31)', wholesale };
    const special = Number(product.specialPrice) > 0 ? Number(product.specialPrice) : Number(product.minimumPrice) || 0;
    return { price: special, label: 'precio especial (consumo E32 / proforma)', wholesale };
  }
  /** Al digitar el Desc. % el precio cambia; no puede quedar por debajo del mínimo o del especial. */
  onQuoteDiscountChange(): void {
    const value = Number(this.lineEditor.discount);
    this.lineEditor.discount = !Number.isFinite(value) || value < 0 ? 0 : value > 99.99 ? 99.99 : value;
    if (!this.lineEditor.basePrice) this.lineEditor.basePrice = Number(this.lineEditor.price) || 0;
    const base = Number(this.lineEditor.basePrice) || 0;
    this.lineEditorMessage = '';
    this.lineEditor.price = this.round2(base * (1 - this.lineEditor.discount / 100));
    const product = this.lineEditorProduct;
    if (!product || !this.lineEditor.discount || base <= 0) return;
    const floor = this.priceFloor(product, Number(this.lineEditor.quantity) || 0);
    if (this.lineEditor.price >= floor.price - 0.005) return;
    const maxPercent = Math.max(0, Math.floor((1 - floor.price / base) * 10000) / 100);
    this.lineEditor.discount = maxPercent;
    this.lineEditor.price = this.round2(base * (1 - maxPercent / 100));
    this.lineEditorMessage = `Descuento máximo ${maxPercent.toFixed(2)} %: el precio no puede bajar del ${floor.label} (RD$${floor.price.toFixed(2)}).`;
  }
  get quoteDiscountTotal(): number { return this.round2(this.quote.lines.reduce((sum, line) => sum + Number(line.discountAmount || 0), 0)); }
  get lineEditorPriceInfo(): { minimum: number; special: number } | null {
    const product = this.lineEditorProduct;
    if (!product) return null;
    return { minimum: this.round2(Number(product.minimumPrice || 0)), special: this.round2(Number(product.specialPrice) > 0 ? Number(product.specialPrice) : Number(product.minimumPrice || 0)) };
  }
  // Igual que la orden de venta: el precio incluye ITBIS, importe = cantidad × precio y el ITBIS se extrae.
  get lineEditorTotal(): number { return this.round2(Number(this.lineEditor.quantity || 0) * Number(this.lineEditor.price || 0)); }
  lineTotal(line: { quantity: number; price: number }): number { return this.round2(Number(line.quantity || 0) * Number(line.price || 0)); }
  lineTax(line: { quantity: number; price: number; itbis: number }): number {
    const total = this.lineTotal(line);
    const rate = Number(line.itbis || 0);
    return rate > 0 ? this.round2(total - total / (1 + rate / 100)) : 0;
  }
  get total() { return this.round2(this.quote.lines.reduce((sum, line) => sum + this.lineTotal(line), 0)); }
  get tax() { return this.round2(this.quote.lines.reduce((sum, line) => sum + this.lineTax(line), 0)); }
  get subtotal() { return this.round2(this.total - this.tax); }
  get filtered() {
    const value = this.search.toLowerCase().trim();
    return this.quotes.filter((quote) => {
      const matchesSearch = !value || [quote.number, quote.customer, quote.rnc, quote.email].join(' ').toLowerCase().includes(value);
      return matchesSearch && (this.statusFilter === 'Todas' || this.displayStatus(quote.status) === this.statusFilter);
    });
  }
  /** Cotización anulada: fila en rojo y valor en 0. */
  isAnnulled(status: string | null | undefined): boolean { return /anulad/i.test(String(status ?? '')); }
  displayStatus(status: string): string { return status?.toLowerCase() === 'activa' ? 'Borrador' : (status || 'Borrador'); }
  statusClass(status: string): string {
    const value = this.displayStatus(status).toLowerCase();
    if (value.includes('factur')) return 'status--accepted';
    if (value.includes('rechaz')) return 'status--rejected';
    if (value.includes('envi') || value.includes('activ')) return 'status--sent';
    return 'status--draft';
  }
  newQuotation() { if (!this.perms.ensure('cotizaciones.crear')) return; this.reset(); this.tab = 'create'; this.quoteStatus = 'Borrador'; this.validityDays = 15; this.taxRate = 18; this.updateValidUntil(); }
  backToList() { this.tab = 'consult'; this.message = ''; }
  updateValidUntil() {
    if (!this.quote.date || this.validityDays === null || this.validityDays === undefined) return;
    const date = new Date(`${this.quote.date}T12:00:00`);
    date.setDate(date.getDate() + Math.max(0, Number(this.validityDays) || 0));
    this.quote.validUntil = date.toISOString().slice(0, 10);
  }
  applyTaxRate() { this.quote.lines.forEach((line) => line.itbis = Number(this.taxRate) || 0); }
  reset() { this.quote = this.emptyQuote(); this.editingId = null; this.isReadOnly = false; this.message = ''; this.isRncInvalid = false; this.quotationUserCode = ''; this.quotationUserName = ''; this.quotationUserLookupVersion += 1; this.resetLineEditor(); }
  onQuoteRncChange(showMessage = false): void {
    const rnc = this.quote.rnc.trim();
    if (!rnc) { this.isRncInvalid = false; this.clearCustomerContact(); return; }
    const client = this.findClientByRnc(rnc);
    if (client) { this.populateClient(client); this.isRncInvalid = false; if (showMessage) this.message = `Cliente registrado: ${client.fullName} (RNC ${client.documentNumber}).`; return; }
    const rncDigits = rnc.replace(/\D/g, '');
    const record = this.data.rncRecords.find((item) => item.rnc.trim().toLowerCase() === rnc.toLowerCase() || (!!rncDigits && item.rnc.replace(/\D/g, '') === rncDigits));
    if (record) { this.quote.customer = record.legalName?.trim() || record.tradeName; this.quote.rnc = record.rnc; this.quote.phone = record.phone ?? ''; this.quote.email = record.email ?? ''; this.quote.address = record.address ?? ''; this.isRncInvalid = false; if (showMessage) this.message = `RNC registrado: ${record.legalName} (${record.rnc}).`; return; }
    this.clearCustomerContact(); this.isRncInvalid = true; if (showMessage) this.message = 'RNC inválido. Debe estar registrado en Clientes o en el catálogo RNC.';
  }
  async onQuoteRncEnter(event: Event): Promise<void> {
    event.preventDefault();
    this.onQuoteRncChange(false);
    if (this.isRncInvalid) {
      try {
        const result = await this.rncService.lookup(this.quote.rnc);
        const record: RncRecord = {
          id: 0, rnc: result.rnc, legalName: result.legalName, tradeName: result.tradeName,
          category: result.category, address: result.address, phone: result.phone, email: result.email,
          dgiiStatus: result.dgiiStatus, syncStatus: 'Sincronizado', lastCheck: new Date().toISOString()
        };
        this.data.rncRecords = [record, ...this.data.rncRecords.filter((item) => item.rnc !== record.rnc)];
        this.quote.customer = record.legalName || record.tradeName;
        this.quote.rnc = record.rnc;
        this.quote.phone = record.phone;
        this.quote.email = record.email;
        this.quote.address = record.address;
        this.isRncInvalid = false;
        this.message = `RNC consultado en Megaplus: ${record.legalName}.`;
      } catch (error) {
        this.message = error instanceof Error ? error.message : 'No se pudo consultar el RNC.';
        return;
      }
    }
    this.focusEditorField('quotationCustomer');
  }
  onQuoteCustomerChange(): void {
    this.customerSuggestOpen = true; this.activeCustomerIndex = 0;
    const value = this.quote.customer.trim().toLowerCase();
    // Campo vacío (p. ej. al borrar con Retroceso): no se busca ningún cliente; se limpian sus datos.
    // Antes, un cliente sin empresa o sin documento "coincidía" con el texto vacío y se cargaba solo.
    if (!value) { this.quote.rnc = ''; this.clearCustomerContact(); this.isRncInvalid = false; return; }
    // Igual que Facturación: coincidencia exacta por nombre o por RNC/cédula (con o sin guiones).
    const client = this.findExactCustomer(value);
    // Sin mensajes mientras se escribe: en Cotización los mensajes salen en ventana y cortaban la digitación.
    if (client) { this.populateClient(client); this.isRncInvalid = false; }
  }
  onQuoteCustomerFieldBlur(): void {
    this.onQuoteCustomerBlur();
    if (this.quote.customer.trim()) return;
    this.quote.customer = 'CLIENTE CONTADO'; this.quote.rnc = ''; this.clearCustomerContact(); this.isRncInvalid = false;
  }
  private findExactCustomer(input: string): ClientRecord | undefined {
    const value = input.trim().toLowerCase();
    if (!value) return undefined;
    const digits = value.replace(/\D/g, '');
    const fiscal = (digits.length === 9 || digits.length === 11) && !/[a-z]/i.test(value);
    return this.clients.find((item) => {
      if (String(item.fullName ?? '').trim().toLowerCase() === value) return true;
      const document = String(item.documentNumber ?? '').trim().toLowerCase();
      if (!document) return false;
      return document === value || (fiscal && document.replace(/\D/g, '') === digits);
    });
  }
  /** Busca el cliente por RNC (9 dígitos) o cédula (11), con o sin guiones; igual que Facturación. */
  private findClientByRnc(rnc: string): ClientRecord | undefined {
    const value = rnc.trim().toLowerCase();
    const digits = value.replace(/\D/g, '');
    const fiscal = digits.length === 9 || digits.length === 11;
    return this.clients.find((client) => {
      const document = String(client.documentNumber ?? '').trim().toLowerCase();
      if (!document) return false;
      if (document === value) return true;
      return fiscal && document.replace(/\D/g, '') === digits;
    });
  }
  onQuoteCustomerEnter(event: Event): void {
    event.preventDefault();
    // Enter sin escribir nada: cliente de contado.
    if (!this.quote.customer.trim()) { this.quote.customer = 'CLIENTE CONTADO'; this.customerSuggestOpen = false; this.focusEditorField('quotationAddress'); return; }
    const list = this.filteredCustomerClients;
    const client = this.customerSuggestOpen ? list[this.activeCustomerIndex] ?? list[0] : undefined;
    if (client) { this.selectCustomerSuggestion(client); return; }
    this.customerSuggestOpen = false;
    // Lista cerrada: coincidencia exacta (nombre o RNC/cédula) o el primer cliente de la búsqueda.
    const match = this.findExactCustomer(this.quote.customer) ?? list[0];
    if (match) { this.selectCustomerSuggestion(match); return; }
    this.focusEditorField('quotationAddress');
  }
  getProductFullDescription(product: ProductRecord): string { return [product.description, product.brand, product.type, product.size].filter(Boolean).join(' - '); }
  isActiveProductSuggestion(index: number): boolean { return index === this.activeProductSuggestionIndex; }
  onQuoteProductCodeChange(): void {
    this.lineEditorMessage = ''; this.productSuggestionField = 'code'; this.activeProductSuggestionIndex = 0;
    const product = this.products.find((item) => item.code.trim().toLowerCase() === this.lineEditor.code.trim().toLowerCase());
    if (product) this.selectProduct(product, false); else { this.lineEditor.description = ''; this.lineEditor.price = 0; }
  }
  onQuoteProductNameChange(): void {
    this.lineEditorMessage = ''; this.productSuggestionField = 'name'; this.activeProductSuggestionIndex = 0;
    const value = this.lineEditor.description.trim().toLowerCase();
    const product = this.products.find((item) => this.getProductFullDescription(item).toLowerCase() === value || item.code.trim().toLowerCase() === value);
    if (product) this.selectProduct(product, false); else { this.lineEditor.code = ''; this.lineEditor.price = 0; }
  }
  onQuoteProductCodeEnter(event: Event): void { event.preventDefault(); if (!this.lineEditor.code.trim()) { this.closeProductSuggestions(); this.focusEditorField('quotationLineDescription'); return; } if (this.selectActiveProductSuggestion()) this.focusEditorField('quotationLineQuantity'); else this.lineEditorMessage = `El código "${this.lineEditor.code.trim()}" no existe. Selecciona un producto de la lista.`; }
  onQuoteProductNameEnter(event: Event): void { event.preventDefault(); if (this.selectActiveProductSuggestion()) this.focusEditorField('quotationLineQuantity'); else this.lineEditorMessage = `El producto "${this.lineEditor.description.trim()}" no existe. Selecciona un producto de la lista.`; }
  onProductSuggestionKeydown(event: Event): void {
    if (!(event instanceof KeyboardEvent) || event.key === 'Enter') return;
    if (event.key === 'Escape') { this.closeProductSuggestions(); return; }
    const suggestions = this.productSuggestions;
    if (!suggestions.length || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return;
    event.preventDefault();
    const direction = event.key === 'ArrowDown' ? 1 : -1;
    this.activeProductSuggestionIndex = (this.activeProductSuggestionIndex + direction + suggestions.length) % suggestions.length;
    window.setTimeout(() => document.querySelector('.product-suggestion--active')?.scrollIntoView({ block: 'nearest' }));
  }
  onProductSuggestionFocus(field: 'code' | 'name'): void { this.productSuggestionField = field; this.activeProductSuggestionIndex = 0; }
  onProductSuggestionBlur(): void {
    window.setTimeout(() => {
      const activeElement = document.activeElement;
      if (!(activeElement instanceof HTMLInputElement) || !['quotationLineCode', 'quotationLineDescription'].includes(activeElement.id)) this.closeProductSuggestions();
    }, 120);
  }
  /** Clic en un producto de la lista: se carga y el cursor pasa a Cantidad (igual que con Enter). */
  selectProductSuggestion(product: ProductRecord): void { this.selectProduct(product); this.focusEditorField('quotationLineQuantity'); }
  private selectActiveProductSuggestion(): boolean { const product = this.productSuggestions[this.activeProductSuggestionIndex]; if (!product) return false; this.selectProduct(product); return true; }
  onQuotationUserCodeChange(): void {
    this.quotationUserName = '';
    this.quotationUserLookupVersion += 1;
  }
  async onQuotationUserCodeEnter(event: Event): Promise<void> {
    event.preventDefault();
    const code = this.quotationUserCode.trim();
    const found = code ? await this.lookupQuotationUser(code) : false;
    if (!found) {
      if (!this.message) this.message = code ? 'No se pudo validar la clave.' : 'La clave de usuario es obligatoria.';
      this.focusEditorField('quotationUserCode');
      return;
    }
    this.focusEditorField('quotationLineCode');
  }
  private async lookupQuotationUser(code: string): Promise<boolean> {
    const version = ++this.quotationUserLookupVersion;
    try {
      this.message = '';
      const name = await this.quotations.validateUserKey(code);
      if (version !== this.quotationUserLookupVersion || code !== this.quotationUserCode.trim()) return false;
      this.quotationUserName = name;
      return true;
    } catch (error) {
      if (version === this.quotationUserLookupVersion) { this.quotationUserName = ''; this.message = error instanceof Error ? error.message : 'No se pudo validar la clave.'; }
      return false;
    }
  }
  focusEditorField(eventOrId: Event | string, nextFieldId?: string): void {
    if (eventOrId instanceof Event) eventOrId.preventDefault();
    const fieldId = typeof eventOrId === 'string' ? eventOrId : nextFieldId;
    if (!fieldId) return;
    setTimeout(() => document.getElementById(fieldId)?.focus());
  }
  selectFieldValue(event: FocusEvent): void { setTimeout(() => (event.target as HTMLInputElement | null)?.select()); }
  addQuotationLine(event?: Event): void {
    event?.preventDefault();
    const qty = Number(this.lineEditor.quantity) || 0;
    const price = Number(this.lineEditor.price) || 0;
    if (!this.lineEditor.description.trim()) { this.lineEditorMessage = 'Selecciona un producto de la lista para agregar la línea.'; return; }
    // Misma lógica de precio que la orden de venta: nunca en cero, ni menor al mínimo, ni igual o menor al costo.
    if (qty <= 0 || price <= 0) { this.lineEditorMessage = 'Ingresa cantidad y precio mayores a 0 antes de agregar la línea.'; return; }
    const product = this.lineEditorProduct;
    if (product) {
      if (qty < Number(product.minimumSaleQuantity || 0)) { this.lineEditorMessage = `La cantidad mínima de venta de ${product.description} es ${product.minimumSaleQuantity}.`; return; }
      const floor = this.priceFloor(product, qty);
      const isWholesaleSale = floor.wholesale;
      const minimumAllowedPrice = floor.price;
      if (price <= Number(product.cost || 0) || price < minimumAllowedPrice - 0.005) {
        this.lineEditorMessage = isWholesaleSale
          ? `La venta al por mayor requiere un precio mínimo de RD$${minimumAllowedPrice.toFixed(2)}.`
          : price <= Number(product.cost || 0)
            ? 'El precio no puede ser igual o menor al costo.'
            : `El precio no puede ser menor al ${floor.label}: RD$${minimumAllowedPrice.toFixed(2)}.`;
        return;
      }
    }
    // ITBIS de cada producto (exento = 0), igual que la orden de venta.
    const itbis = product ? (product.exemptItbis ? 0 : Number(product.taxValue ?? this.taxRate) || 0) : Number(this.taxRate) || 0;
    // Descuento por línea (si la empresa lo usa): el precio ya trae el descuento; se guarda el % y el precio original.
    const basePrice = this.discountEnabled && Number(this.lineEditor.basePrice) > price ? Number(this.lineEditor.basePrice) : price;
    const discountPercent = basePrice > price ? Math.round((1 - price / basePrice) * 10000) / 100 : 0;
    const line = { code: this.lineEditor.code.trim(), description: this.lineEditor.description.trim(), quantity: Number(this.lineEditor.quantity), price: Number(this.lineEditor.price), itbis,
      discountPercent, discountAmount: Math.round(qty * (basePrice - price) * 100) / 100, originalPrice: discountPercent ? basePrice : null };
    if (this.editingLineIndex === null) this.quote.lines.push(line); else this.quote.lines[this.editingLineIndex] = line;
    this.resetLineEditor();
    this.focusEditorField('quotationLineCode');
  }
  /** Igual que la orden de venta: al editar solo cantidad y precio; foco en cantidad con su valor seleccionado. */
  editQuotationLine(index: number): void {
    if (this.editingLineIndex !== null) return;
    const line = this.quote.lines[index]; if (!line) return;
    this.editingLineIndex = index;
    this.lineEditor = { code: line.code, description: line.description, quantity: line.quantity, price: line.price, discount: Number(line.discountPercent || 0), basePrice: Number(line.originalPrice || line.price) };
    this.closeProductSuggestions();
    setTimeout(() => { const input = document.getElementById('quotationLineQuantity') as HTMLInputElement | null; input?.focus(); input?.select(); });
  }
  /** Mientras se edita una línea no se puede tocar el detalle. */
  removeQuotationLine(index: number): void { if (this.editingLineIndex !== null) return; this.quote.lines.splice(index, 1); }
  private resetLineEditor(): void { this.editingLineIndex = null; this.lineEditor = { code: '', description: '', quantity: 1, price: 0, discount: 0, basePrice: 0 }; this.lineEditorMessage = ''; this.closeProductSuggestions(); }
  private selectProduct(product: ProductRecord, closeSuggestions = true): void { this.lineEditor = { ...this.lineEditor, code: product.code, description: this.getProductFullDescription(product), price: Number(product.salePrice ?? 0), discount: 0, basePrice: Number(product.salePrice ?? 0) }; this.lineEditorMessage = ''; if (closeSuggestions) this.closeProductSuggestions(); }
  private closeProductSuggestions(): void { this.productSuggestionField = null; this.activeProductSuggestionIndex = 0; }
  private populateClient(client: ClientRecord): void { this.quote.customer = client.fullName; this.quote.rnc = this.clientFiscalDocument(client); this.quote.phone = client.phone ?? ''; this.quote.email = client.email ?? ''; this.quote.address = client.address ?? ''; }
  /** RNC (9 dígitos) o cédula (11 dígitos) del cliente, sea cual sea su tipo de documento; un código interno no se usa como RNC. */
  private clientFiscalDocument(client: ClientRecord): string {
    const document = String(client.documentNumber ?? '').trim();
    const digits = document.replace(/\D/g, '');
    return digits.length === 9 || digits.length === 11 ? document : '';
  }
  private clearCustomerContact(): void { this.quote.customer = ''; this.quote.phone = ''; this.quote.email = ''; this.quote.address = ''; }
  private round2(value: number): number { return Math.round((Number(value) || 0) * 100) / 100; }
  private async loadClients(): Promise<void> { try { const clients = await this.clientsService.getClients(); if (clients.length) this.data.clients = clients; } catch {} }
  private async loadProducts(): Promise<void> { try { const products = await this.productsService.getProducts(); if (products.length) this.data.products = products; } catch {} }
  private async loadRncRecords(): Promise<void> { try { const records = await this.rncService.getRecords(); if (records.length) this.data.rncRecords = records; } catch {} }
  private async loadUsers(): Promise<void> { try { const session = this.auth.currentUser ?? await this.auth.restoreSession(); if (session) this.data.users = await this.usersService.getUsers(session.companyId); } catch {} }
  async load() { try { this.quotes = await this.quotations.list(); } catch (error) { this.message = error instanceof Error ? error.message : 'No se pudieron cargar las cotizaciones.'; } }
  private payload(): Omit<Quotation, 'id' | 'number'> { return { date: this.quote.date, validUntil: this.quote.validUntil, customer: this.quote.customer.trim(), rnc: this.quote.rnc.trim(), phone: this.quote.phone.trim(), email: this.quote.email.trim(), address: this.quote.address.trim(), notes: this.quote.notes.trim(), subtotal: this.subtotal, itbis: this.tax, total: this.total, status: this.quoteStatus, lines: this.quote.lines.map((line) => ({ ...line, code: line.code.trim(), description: line.description.trim(), quantity: Number(line.quantity), price: Number(line.price), itbis: Number(line.itbis), total: this.lineTotal(line) })) }; }
  async save() { if (!this.perms.ensure(this.editingId ? 'cotizaciones.editar' : 'cotizaciones.crear')) return; if (this.isReadOnly) return; // La cotización queda a nombre del usuario que inició sesión (ya no se pide código de usuario).
    const validUser = true; if (this.isRncInvalid || !validUser || !this.quote.customer.trim() || !this.quote.lines.length || this.quote.lines.some((line) => !line.description.trim() || line.quantity <= 0)) { this.message = this.isRncInvalid ? 'RNC inválido. Regístralo en Clientes o en el catálogo RNC antes de guardar.' : !validUser ? 'Indica un código de usuario activo antes de guardar.' : 'Completa el cliente y agrega al menos un producto antes de guardar.'; return; }
    // Si se digitó el RNC al final, el piso cambia (mínimo con RNC, especial sin RNC): se revisan todas las líneas.
    const belowFloor = this.quote.lines.map((line, index) => { const product = this.products.find((item) => item.code.trim().toLowerCase() === line.code.trim().toLowerCase()); if (!product) return null; const floor = this.priceFloor(product, Number(line.quantity) || 0); return Number(line.price) < floor.price - 0.005 ? `#${index + 1} ${line.description} (RD$${Number(line.price).toFixed(2)}; ${floor.label}: RD$${floor.price.toFixed(2)})` : null; }).filter((item): item is string => !!item);
    if (belowFloor.length) { this.message = `No se puede guardar: ${belowFloor.length} línea(s) con precio por debajo del permitido. ${belowFloor.slice(0, 3).join('; ')}${belowFloor.length > 3 ? '…' : ''}. Corrige el precio o el descuento.`; return; }
    try { const payload = this.payload(); if (this.editingId) { if (!window.confirm('Se reemplazarán las líneas actuales de la cotización. ¿Deseas guardar los cambios?')) return; await this.quotations.update(this.editingId, payload); this.message = 'Cotización actualizada correctamente.'; } else { const saved = await this.quotations.create(payload); this.quote.number = saved.number; this.editingId = saved.id; this.quoteStatus = 'Borrador'; this.message = `Cotización ${saved.number} creada correctamente.`; } await this.load(); } catch (error) { this.message = error instanceof Error ? error.message : 'No se pudo guardar la cotización.'; } }
  /** Convertida en orden de venta (o ya facturada): solo se puede consultar. */
  isLocked(item: Quotation): boolean {
    return !!item.orderNumber || !!item.invoiceNumber || this.displayStatus(item.status) === 'Facturada';
  }

  async edit(item: Quotation) {
    if (!this.perms.ensure('cotizaciones.editar')) return;
    if (this.isLocked(item)) { await this.view(item); return; }
    const detail = await this.quotations.get(item.id);
    if (!detail) return;
    this.openQuotation(detail, false);
  }
  async view(item: Quotation): Promise<void> {
    const detail = await this.quotations.get(item.id);
    if (!detail) return;
    this.openQuotation(detail, true);
  }
  private openQuotation(detail: Quotation, readOnly: boolean): void {
    this.editingId = detail.id;
    this.quote = { number: detail.number, date: detail.date, validUntil: detail.validUntil, customer: detail.customer, rnc: detail.rnc, phone: detail.phone, email: detail.email, address: detail.address, notes: detail.notes, lines: detail.lines.map(({ total, ...line }) => line) };
    this.quoteStatus = this.displayStatus(detail.status);
    this.isReadOnly = readOnly;
    this.taxRate = Number(detail.lines[0]?.itbis ?? 18);
    if (detail.validUntil) this.validityDays = Math.max(0, Math.round((new Date(`${detail.validUntil}T12:00:00`).getTime() - new Date(`${detail.date}T12:00:00`).getTime()) / 86400000));
    this.tab = 'create';
    this.message = readOnly ? `Consultando ${detail.number}.` : `Editando ${detail.number}.`;
  }
  async convert(item: Quotation): Promise<void> {
    if (!this.perms.ensure('cotizaciones.convertir')) return;
    if (this.transactionQuotation && item.orderNumber) { this.message = `Esta cotización ya fue convertida en la orden ${item.orderNumber}.`; return; }
    if (!this.transactionQuotation && this.displayStatus(item.status) === 'Facturada') { this.message = 'Esta cotización ya fue convertida en factura.'; return; }
    const detail = await this.quotations.get(item.id);
    if (!detail) return;
    try {
      if (!this.transactionQuotation) await this.quotations.markAsInvoiced(detail.id);
      sessionStorage.setItem('saltor.quotationInvoiceDraft', JSON.stringify(detail));
      await this.load();
      // El mismo borrador puede continuar como factura o como orden de venta.
      await this.router.navigateByUrl(this.transactionQuotation ? '/transacciones/orden-venta' : '/facturacion');
    } catch (error) {
      this.message = error instanceof Error ? error.message : 'No se pudo convertir la cotización en factura.';
    }
  }
  async print(item: Quotation) {
    let q: Quotation | null;
    try {
      q = await this.quotations.get(item.id);
    } catch (error) {
      this.message = error instanceof Error ? error.message : 'No se pudo cargar la cotización para imprimir.';
      return;
    }
    if (!q) {
      this.message = 'No se encontró la cotización seleccionada para imprimir.';
      return;
    }
    const session = await this.auth.restoreSession();
    const seller = session?.fullName ?? this.data.userName;
    let company = this.data.companies.find((item) => item.id === session?.companyId) ?? null;
    try {
      const companies = await this.companiesService.getCompanies();
      company = companies.find((item) => item.id === session?.companyId) ?? company;
    } catch {
      // Si el listado no está disponible, se conserva la empresa de la sesión cargada en memoria.
    }
    let isHalfLetter = false;
    try {
      isHalfLetter = await this.printSettings.getPaper() === 'media_carta';
    } catch {
      // La impresión debe seguir disponible aunque no pueda leerse la preferencia.
      isHalfLetter = false;
    }
    const formatAmount = (value: number): string => Number(value || 0).toLocaleString('es-DO', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const lineItbis = (line: { total: number; itbis: number }) => Number(line.itbis) > 0 ? line.total - line.total / (1 + Number(line.itbis) / 100) : 0;
    const thermalRows = q.lines.map((line) => {
      const itbis = lineItbis(line);
      return `<tr><td><b>${this.e(line.description)}</b><br><small>${formatAmount(line.quantity)} x ${formatAmount(line.price)} &nbsp; ITBIS ${formatAmount(itbis)} &nbsp; VALOR ${formatAmount(line.total)}</small></td></tr>`;
    }).join('');
    // Media carta: una fila por producto con sus columnas (precio por unidad con ITBIS incluido).
    const halfLetterRows = q.lines.map((line) => {
      const itbis = lineItbis(line);
      const unitPrice = line.quantity ? line.total / line.quantity : line.price;
      return `<tr><td>${this.e(line.code || '')}</td><td>${this.e(line.description)}</td><td class="num">${formatAmount(line.quantity)}</td><td class="num">${formatAmount(unitPrice)}</td><td class="num">${formatAmount(itbis)}</td><td class="num">${formatAmount(line.total)}</td></tr>`;
    }).join('');
    const companyName = [session?.companyName, company?.tradeName, company?.legalName, this.data.companyName, 'SALTOR SYSTEM']
      .map((value) => String(value ?? '').trim())
      .find(Boolean) as string;
    const thermalHtml = `<!doctype html><html><head><meta charset="utf-8"><title>Cotización ${this.e(q.number)}</title><style>
      @page { size:80mm auto; margin:0; } * { box-sizing:border-box; } body { color:#111; font:11px Arial,sans-serif; margin:0; width:80mm; } .print-document { padding:4mm; width:80mm; } .center{text-align:center}.logo{display:block;max-width:42mm;max-height:22mm;object-fit:contain;margin:0 auto 4px}h1{font-size:14px;margin:0 0 3px} p{margin:3px 0}.rule{border-top:1px dashed #111;margin:5px 0}.doc span{display:inline-block;min-width:72px}table{border-collapse:collapse;width:100%}th,td{border-bottom:1px dashed #777;padding:4px 1px;text-align:left;vertical-align:top;font-size:10px}small{font-size:9px;white-space:nowrap}.total p{display:flex;justify-content:space-between}.grand{font-size:14px;font-weight:700}
    </style></head><body><main class="print-document"><section class="center">${company?.logoUrl ? `<img class="logo" src="${this.e(company.logoUrl)}" alt="">` : ''}<h1>${this.e(companyName)}</h1><p>RNC: ${this.e(company?.rnc || '')}</p><p>${this.e(company?.address || '')}</p><p>Tel.: ${this.e(company?.phone || '')}</p></section><div class="rule"></div><section class="doc"><p class="center"><b>COTIZACIÓN ${this.e(q.number)}</b></p><p><span>Fecha:</span>${q.date}</p><p>Cliente: ${this.e(q.customer)}</p><p>RNC/Cédula: ${this.e(q.rnc || 'N/D')}</p><p>Dirección: ${this.e(q.address || 'N/D')}</p><p>Teléfono: ${this.e(q.phone || 'N/D')}</p><p>Vendedor: ${this.e(seller)}</p></section><div class="rule"></div><table><thead><tr><th>DESCRIPCIÓN</th></tr></thead><tbody>${thermalRows}</tbody></table><div class="rule"></div><section class="total"><p><span>Subtotal</span><b>${formatAmount(q.subtotal)}</b></p><p><span>ITBIS</span><b>${formatAmount(q.itbis)}</b></p><p class="grand"><span>TOTAL</span><span>${formatAmount(q.total)}</span></p></section><div class="rule"></div><p class="center">Gracias por su preferencia</p></main><script>window.onload=function(){setTimeout(function(){window.focus();window.print();},250)}<\/script></body></html>`;
    const halfLetterHtml = `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Cotización ${this.e(q.number)}</title><style>
      @page{size:letter portrait;margin:0}*{box-sizing:border-box}html{padding:0!important;margin:0!important}body{width:100%!important;min-height:100%!important;margin:0!important;padding:1cm!important;color:#111;font-family:Arial,sans-serif;font-size:10px}.page{width:100%!important;min-height:4.01in;display:flex;flex-direction:column}.company{text-align:center;line-height:1.22;margin-bottom:8px;padding-top:8px}.company-logo{display:block;max-width:1.15in;max-height:.52in;object-fit:contain;margin:0 auto 4px}.company-name{display:block;margin:0 0 4px;font-size:15px;font-weight:800;line-height:1.15}.company p{margin:1px 0;font-size:10px}.header{display:grid;grid-template-columns:1fr 2.05in;gap:.3in;align-items:end}.customer-label{font-weight:700;font-size:11px;margin:0 0 -1px 6px}.customer{border:1px solid #111;min-height:.83in;padding:5px 6px;font-size:11px}.customer .rnc{margin-top:22px;text-align:center}.quote-title{text-align:center;letter-spacing:4px;font-weight:800;font-size:16px;margin:0 0 1px}.quote-info{border:1px solid #111;padding:7px 12px;font-size:11px;line-height:1.35}.quote-info div{display:grid;grid-template-columns:.72in 1fr}.quote-info b{font-size:11px}.items{width:100%;border-collapse:collapse;margin-top:9px;border-top:1px solid #111}.items th{font-weight:400;text-align:left;border-bottom:1px solid #111;padding:1px 4px;font-size:10px;white-space:nowrap}.items td{padding:3px 4px;vertical-align:top;font-size:10px}.items{table-layout:fixed}.items td{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;padding:1px 4px}.items .num{text-align:right}.items .c-code{width:13%}.items .c-desc{width:35%}.items .c-qty{width:10%}.items .c-price{width:14%}.items .c-tax{width:12%}.items .c-total{width:16%}.footer{margin-top:auto;border-top:1px solid #111;display:grid;grid-template-columns:1fr 2.15in;gap:18px;padding:5px 8px 0}.terms{text-align:center;font-size:10px;font-weight:700;line-height:1.25}.page-number{font-size:10px;font-style:italic;margin-top:13px}.totals{font-size:11px}.totals div{display:flex;justify-content:space-between;padding:1px 0}.totals b{font-size:11px}
    </style></head><body><main class="page"><section class="company">${company?.logoUrl ? `<img class="company-logo" src="${this.e(company.logoUrl)}" alt="">` : ''}<h1 class="company-name">${this.e(companyName)}</h1><p>${this.e(company?.address || '')}</p><p>${this.e(company?.phone || '')}</p><p>${this.e(company?.rnc || '')}</p></section><section class="header"><div><p class="customer-label">PARA:</p><div class="customer"><div>${this.e(q.customer)}</div><div class="rnc">${this.e(q.rnc || '')}</div></div></div><div><p class="quote-title">COTIZACION</p><div class="quote-info"><div><b>No.</b><strong>${this.e(q.number)}</strong></div><div><b>Fecha</b><span>${this.e(q.date)}</span></div><div><b>Vendedor</b><span>${this.e(seller)}</span></div></div></div></section><table class="items"><thead><tr><th class="c-code">Codigo</th><th class="c-desc">Descripcion</th><th class="num c-qty">Cantidad</th><th class="num c-price">Precio x unid</th><th class="num c-tax">Itbis</th><th class="num c-total">Valor Total</th></tr></thead><tbody>${halfLetterRows}</tbody></table><footer class="footer"><div><div class="terms">${this.e(q.notes || 'Estos precios están sujetos a cambio sin previo aviso')}</div><div class="page-number">Pag 1/1</div></div><div class="totals"><div><b>Sub-Total</b><span>${formatAmount(q.subtotal)}</span></div><div><b>Itbis</b><span>${formatAmount(q.itbis)}</span></div><div><b>Total</b><span>${formatAmount(q.total)}</span></div></div></footer></main><script>window.onload=function(){setTimeout(function(){window.focus();window.print();},250)}<\/script></body></html>`;
    const html = isHalfLetter ? halfLetterHtml : thermalHtml;
    try {
      const result = await this.qzPrintService.printHtml(html, `Cotización ${q.number}`, isHalfLetter ? 'width=1000,height=680' : 'width=420,height=700');
      if (result === 'unavailable') this.message = 'No fue posible abrir la impresión. Permite las ventanas emergentes e inténtalo de nuevo.';
    } catch (error) {
      this.message = error instanceof Error ? error.message : 'No se pudo preparar la impresión de la cotización.';
    }
  }
  /** PDF en papel carta con todos los datos de la cotización: empresa, cliente, detalle, totales y notas. */
  async pdf(item: Quotation) {
    let q: Quotation | null;
    try { q = await this.quotations.get(item.id); } catch (error) { this.message = error instanceof Error ? error.message : 'No se pudo cargar la cotización.'; return; }
    if (!q) { this.message = 'No se encontró la cotización seleccionada.'; return; }
    const session = await this.auth.restoreSession();
    const seller = session?.fullName ?? this.data.userName ?? '';
    let company = this.data.companies.find((entry) => entry.id === session?.companyId) ?? null;
    try { company = (await this.companiesService.getCompanies()).find((entry) => entry.id === session?.companyId) ?? company; } catch { /* se usa la empresa en memoria */ }
    const companyName = [company?.legalName, company?.tradeName, session?.companyName, this.data.companyName, 'SALTOR SYSTEM'].map((value) => String(value ?? '').trim()).find(Boolean) as string;
    const { jsPDF } = await import('jspdf');
    const doc = new jsPDF({ unit: 'mm', format: 'letter' });
    const pageW = doc.internal.pageSize.getWidth(); const pageH = doc.internal.pageSize.getHeight();
    const left = 14; const right = pageW - 14; const width = right - left;
    const money = (value: number) => Number(value || 0).toLocaleString('es-DO', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const dmy = (value: string) => { const m = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})/); return m ? `${m[3]}/${m[2]}/${m[1]}` : (value || 'N/D'); };
    const lineItbis = (line: { total: number; itbis: number }) => Number(line.itbis) > 0 ? line.total - line.total / (1 + Number(line.itbis) / 100) : 0;
    const hasDiscount = q.lines.some((line) => Number(line.discountAmount || 0) > 0 || Number(line.discountPercent || 0) > 0);
    const discountTotal = q.lines.reduce((sum, line) => sum + Number(line.discountAmount || 0), 0);
    const ink: [number, number, number] = [17, 24, 39]; const muted: [number, number, number] = [90, 100, 115]; const accent: [number, number, number] = [21, 82, 106]; const rule: [number, number, number] = [205, 213, 223];
    const text = (value: string, x: number, y: number, opts: { size?: number; bold?: boolean; color?: [number, number, number]; align?: 'left' | 'right' | 'center'; maxWidth?: number } = {}) => {
      doc.setFont('helvetica', opts.bold ? 'bold' : 'normal'); doc.setFontSize(opts.size ?? 9); doc.setTextColor(...(opts.color ?? ink));
      const content = opts.maxWidth ? doc.splitTextToSize(value, opts.maxWidth) : value;
      doc.text(content, x, y, { align: opts.align ?? 'left' });
      return Array.isArray(content) ? content.length : 1;
    };

    // Logo (si se puede cargar).
    let logo: string | null = null;
    if (company?.logoUrl) {
      try {
        const blob = await (await fetch(company.logoUrl)).blob();
        logo = await new Promise<string>((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.onerror = reject; reader.readAsDataURL(blob); });
      } catch { logo = null; }
    }

    // Encabezado: empresa a la izquierda, título y datos de la cotización a la derecha.
    let y = 16; let textX = left;
    if (logo) {
      try { const props = doc.getImageProperties(logo); const h = 18; const w = Math.min(40, (props.width / props.height) * h); doc.addImage(logo, left, y - 4, w, h); textX = left + w + 4; } catch { textX = left; }
    }
    text(companyName, textX, y + 1, { size: 13, bold: true, maxWidth: 100 });
    const companyLines = [company?.rnc ? `RNC: ${company.rnc}` : '', company?.address || '', [company?.phone ? `Tel.: ${company.phone}` : '', company?.email || ''].filter(Boolean).join('   ')].filter(Boolean);
    let cy = y + 6; companyLines.forEach((line) => { cy += 4.3 * text(line, textX, cy, { size: 8.5, color: muted, maxWidth: 100 }); });
    text('COTIZACIÓN', right, y + 1, { size: 18, bold: true, color: accent, align: 'right' });
    const info: [string, string][] = [['No.', q.number], ['Fecha', dmy(q.date)], ['Válida hasta', q.validUntil ? dmy(q.validUntil) : 'N/D'], ['Vendedor', seller || 'N/D'], ['Estado', q.status || 'N/D']];
    let iy = y + 8; info.forEach(([label, value]) => { text(`${label}:`, right - 52, iy, { size: 8.5, color: muted }); text(value, right, iy, { size: 8.5, bold: label === 'No.', align: 'right' }); iy += 4.6; });
    y = Math.max(cy, iy) + 3;
    doc.setDrawColor(...accent); doc.setLineWidth(0.6); doc.line(left, y, right, y); y += 6;

    // Datos del cliente.
    const clientRows: [string, string][] = [['Cliente', q.customer || 'CLIENTE CONTADO'], ['RNC / Cédula', q.rnc || 'N/D'], ['Teléfono', q.phone || 'N/D'], ['Correo', q.email || 'N/D'], ['Dirección', q.address || 'N/D']];
    text('DATOS DEL CLIENTE', left, y, { size: 9, bold: true, color: accent }); y += 2;
    const boxTop = y; y += 5;
    const half = width / 2;
    const placeClient = (label: string, value: string, x: number, yy: number, w: number) => { text(label, x, yy, { size: 7.5, color: muted }); return text(value, x, yy + 4, { size: 9, bold: label === 'Cliente', maxWidth: w }); };
    const n1 = placeClient(clientRows[0][0], clientRows[0][1], left + 3, y, half - 6); placeClient(clientRows[1][0], clientRows[1][1], left + half + 3, y, half - 6);
    y += 5 + 4 * n1 + 2;
    placeClient(clientRows[2][0], clientRows[2][1], left + 3, y, half - 6); placeClient(clientRows[3][0], clientRows[3][1], left + half + 3, y, half - 6);
    y += 10;
    const n5 = placeClient(clientRows[4][0], clientRows[4][1], left + 3, y, width - 6);
    y += 5 + 4 * n5;
    doc.setDrawColor(...rule); doc.setLineWidth(0.3); doc.roundedRect(left, boxTop, width, y - boxTop, 1.5, 1.5); y += 7;

    // Detalle de productos.
    type Col = { title: string; w: number; align: 'left' | 'right' };
    const cols: Col[] = hasDiscount
      ? [{ title: 'Código', w: 22, align: 'left' }, { title: 'Descripción', w: 66, align: 'left' }, { title: 'Cant.', w: 15, align: 'right' }, { title: 'Precio', w: 22, align: 'right' }, { title: 'Desc. %', w: 15, align: 'right' }, { title: 'ITBIS', w: 20, align: 'right' }, { title: 'Total', w: 28, align: 'right' }]
      : [{ title: 'Código', w: 24, align: 'left' }, { title: 'Descripción', w: 78, align: 'left' }, { title: 'Cant.', w: 16, align: 'right' }, { title: 'Precio', w: 24, align: 'right' }, { title: 'ITBIS', w: 20, align: 'right' }, { title: 'Total', w: 26, align: 'right' }];
    const scale = width / cols.reduce((sum, col) => sum + col.w, 0); cols.forEach((col) => col.w *= scale);
    const drawHeader = () => {
      doc.setFillColor(...accent); doc.rect(left, y - 4.5, width, 7, 'F');
      let x = left; cols.forEach((col) => { text(col.title, col.align === 'right' ? x + col.w - 2 : x + 2, y, { size: 8.5, bold: true, color: [255, 255, 255], align: col.align }); x += col.w; });
      y += 6;
    };
    const footerSpace = 18;
    drawHeader();
    q.lines.forEach((line, index) => {
      const unitPrice = line.quantity ? line.total / line.quantity : line.price;
      const values = hasDiscount
        ? [line.code || '', line.description, money(line.quantity), money(unitPrice), Number(line.discountPercent || 0) ? `${money(Number(line.discountPercent))}%` : '', money(lineItbis(line)), money(line.total)]
        : [line.code || '', line.description, money(line.quantity), money(unitPrice), money(lineItbis(line)), money(line.total)];
      doc.setFont('helvetica', 'normal'); doc.setFontSize(8.5);
      const descLines = doc.splitTextToSize(line.description || '', cols[1].w - 4) as string[];
      const rowH = Math.max(1, descLines.length) * 4 + 2.5;
      if (y + rowH > pageH - footerSpace) { doc.addPage(); y = 18; drawHeader(); }
      if (index % 2 === 1) { doc.setFillColor(244, 247, 251); doc.rect(left, y - 4, width, rowH, 'F'); }
      let x = left;
      cols.forEach((col, ci) => {
        if (ci === 1) { doc.setFont('helvetica', 'normal'); doc.setFontSize(8.5); doc.setTextColor(...ink); doc.text(descLines, x + 2, y); }
        else text(values[ci], col.align === 'right' ? x + col.w - 2 : x + 2, y, { size: 8.5, align: col.align });
        x += col.w;
      });
      y += rowH;
    });
    doc.setDrawColor(...rule); doc.line(left, y - 2.5, right, y - 2.5);

    // Totales y notas.
    const totals: [string, string, boolean][] = [['Subtotal', money(q.subtotal), false], ...(discountTotal > 0 ? [['Descuento', `-${money(discountTotal)}`, false] as [string, string, boolean]] : []), ['ITBIS', money(q.itbis), false], ['TOTAL RD$', money(q.total), true]];
    const notes = q.notes?.trim() || 'Estos precios están sujetos a cambio sin previo aviso.';
    doc.setFont('helvetica', 'normal'); doc.setFontSize(8.5);
    const noteLines = doc.splitTextToSize(notes, width - 80) as string[];
    const blockH = Math.max(totals.length * 6 + 4, noteLines.length * 4 + 10);
    if (y + blockH + 30 > pageH - footerSpace) { doc.addPage(); y = 18; }
    y += 4;
    const totalsTop = y;
    totals.forEach(([label, value, strong]) => {
      if (strong) { doc.setFillColor(...accent); doc.rect(right - 70, y - 4.5, 70, 7, 'F'); }
      text(label, right - 67, y, { size: strong ? 10 : 9, bold: strong, color: strong ? [255, 255, 255] : muted });
      text(value, right - 3, y, { size: strong ? 10 : 9, bold: true, color: strong ? [255, 255, 255] : ink, align: 'right' });
      y += strong ? 8 : 6;
    });
    text('NOTAS Y CONDICIONES', left, totalsTop, { size: 8.5, bold: true, color: accent });
    doc.setFont('helvetica', 'normal'); doc.setFontSize(8.5); doc.setTextColor(...ink); doc.text(noteLines, left, totalsTop + 5);
    y = Math.max(y, totalsTop + 5 + noteLines.length * 4) + 22;

    // Firmas.
    if (y > pageH - footerSpace) { doc.addPage(); y = 40; }
    doc.setDrawColor(...ink); doc.setLineWidth(0.3);
    doc.line(left + 5, y, left + 75, y); doc.line(right - 75, y, right - 5, y);
    text('Preparado por', left + 40, y + 4.5, { size: 8.5, color: muted, align: 'center' });
    text('Aceptado por el cliente', right - 40, y + 4.5, { size: 8.5, color: muted, align: 'center' });

    // Pie de página en todas las páginas.
    const pages = doc.getNumberOfPages();
    for (let page = 1; page <= pages; page += 1) {
      doc.setPage(page);
      doc.setDrawColor(...rule); doc.setLineWidth(0.3); doc.line(left, pageH - 12, right, pageH - 12);
      text(`${companyName} · Cotización ${q.number}`, left, pageH - 7.5, { size: 7.5, color: muted });
      text(`Página ${page} de ${pages}`, right, pageH - 7.5, { size: 7.5, color: muted, align: 'right' });
    }
    doc.save(`cotizacion-${q.number}.pdf`);
  }
  private e(value: string) { return String(value || '').replace(/[&<>'\"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[c] || c)); }
}
