import { CommonModule } from '@angular/common';
import { Component, OnDestroy, OnInit } from '@angular/core';
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';
import { FormsModule } from '@angular/forms';
import Swal from 'sweetalert2';

import { PaymentMethod, PaymentMethodsService } from '../../core/services/payment-methods/payment-methods.service';
import {
  Receipt, ReceivableClient, ReceivableInvoice, ReceivablesService
} from '../../core/services/receivables/receivables.service';
import { SupabaseService } from '../../core/services/supabase/supabase.service';

type Tab = 'clientes' | 'facturas' | 'recibos';

interface AgingBucket { key: string; label: string; amount: number; count: number; tone: string; }

interface ClientSummary {
  clientId: number | null;
  name: string;
  document: string;
  invoices: number;
  balance: number;
  overdue: number;
  maxDaysOverdue: number;
  creditLimit: number;
  overLimit: boolean;
}

interface PaymentRow { invoice: ReceivableInvoice; selected: boolean; amount: number; }

interface StatementLine { date: string; type: string; document: string; detail: string; charge: number; credit: number; balance: number; }

interface CompanyInfo { name: string; rnc: string; address: string; phone: string; }

const CREDIT_PAYMENT_CODE = 4;

@Component({
  selector: 'app-receivables-page',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './receivables-page.component.html',
  styleUrls: ['./receivables-page.component.scss']
})
export class ReceivablesPageComponent implements OnInit, OnDestroy {
  tab: Tab = 'clientes';
  invoices: ReceivableInvoice[] = [];
  clients: ReceivableClient[] = [];
  receipts: Receipt[] = [];
  paymentMethods: PaymentMethod[] = [];
  company: CompanyInfo = { name: '', rnc: '', address: '', phone: '' };

  isLoading = false;
  errorMessage = '';
  search = '';
  onlyOverdue = false;
  receiptSearch = '';

  // Registrar cobro
  isPaymentOpen = false;
  isSaving = false;
  paymentError = '';
  paymentClientId: number | null = null;
  paymentDate = this.today();
  paymentCode = 1;
  paymentReference = '';
  paymentNotes = '';
  amountReceived: number | null = null;
  paymentRows: PaymentRow[] = [];

  constructor(
    private readonly receivables: ReceivablesService,
    private readonly paymentMethodsService: PaymentMethodsService,
    private readonly supabase: SupabaseService,
    private readonly sanitizer: DomSanitizer
  ) {}

  ngOnDestroy(): void { this.closeStatement(); }

  async ngOnInit(): Promise<void> {
    await this.load();
    void this.loadCompany();
  }

  async load(): Promise<void> {
    this.isLoading = true;
    this.errorMessage = '';
    try {
      const [invoices, clients, receipts, methods] = await Promise.all([
        this.receivables.getInvoices(),
        this.receivables.getClients(),
        this.receivables.getReceipts(),
        this.paymentMethods.length ? Promise.resolve(this.paymentMethods) : this.paymentMethodsService.getPaymentMethods()
      ]);
      this.invoices = invoices;
      this.clients = clients;
      this.receipts = receipts;
      this.paymentMethods = methods;
    } catch (error) {
      this.errorMessage = this.messageFrom(error, 'No se pudieron cargar las cuentas por cobrar.');
    } finally {
      this.isLoading = false;
    }
  }

  // -------------------------------------------------------------------------
  // Resumen
  // -------------------------------------------------------------------------
  get totalReceivable(): number { return this.sum(this.invoices.map((i) => i.balance)); }
  get totalOverdue(): number { return this.sum(this.invoices.filter((i) => i.daysOverdue > 0).map((i) => i.balance)); }
  get clientsWithBalance(): number { return new Set(this.invoices.map((i) => i.clientId ?? `n:${i.clientName}`)).size; }
  get collectedThisMonth(): number {
    const month = this.today().slice(0, 7);
    return this.sum(this.receipts.filter((r) => r.status === 'Activo' && r.date?.startsWith(month)).map((r) => r.total));
  }

  get aging(): AgingBucket[] {
    const buckets: AgingBucket[] = [
      { key: 'current', label: 'Por vencer', amount: 0, count: 0, tone: 'ok' },
      { key: '1-30', label: '1 a 30 días', amount: 0, count: 0, tone: 'low' },
      { key: '31-60', label: '31 a 60 días', amount: 0, count: 0, tone: 'mid' },
      { key: '61-90', label: '61 a 90 días', amount: 0, count: 0, tone: 'high' },
      { key: '90+', label: 'Más de 90 días', amount: 0, count: 0, tone: 'critical' }
    ];
    for (const invoice of this.invoices) {
      const d = invoice.daysOverdue;
      const bucket = d <= 0 ? buckets[0] : d <= 30 ? buckets[1] : d <= 60 ? buckets[2] : d <= 90 ? buckets[3] : buckets[4];
      bucket.amount += invoice.balance;
      bucket.count += 1;
    }
    return buckets;
  }

  agingShare(bucket: AgingBucket): number {
    return this.totalReceivable > 0 ? Math.max(bucket.amount / this.totalReceivable * 100, bucket.amount > 0 ? 2 : 0) : 0;
  }

  get clientSummaries(): ClientSummary[] {
    const map = new Map<string, ClientSummary>();
    for (const invoice of this.invoices) {
      const key = invoice.clientId != null ? `c${invoice.clientId}` : `n${invoice.clientName}`;
      const client = invoice.clientId != null ? this.clients.find((c) => c.id === invoice.clientId) : undefined;
      const row = map.get(key) ?? {
        clientId: invoice.clientId, name: invoice.clientName, document: invoice.clientDocument,
        invoices: 0, balance: 0, overdue: 0, maxDaysOverdue: 0, creditLimit: client?.creditLimit ?? 0, overLimit: false
      };
      row.invoices += 1;
      row.balance += invoice.balance;
      if (invoice.daysOverdue > 0) row.overdue += invoice.balance;
      row.maxDaysOverdue = Math.max(row.maxDaysOverdue, invoice.daysOverdue);
      row.overLimit = row.creditLimit > 0 && row.balance > row.creditLimit;
      map.set(key, row);
    }
    const term = this.search.trim().toLowerCase();
    return [...map.values()]
      .filter((r) => !term || `${r.name} ${r.document}`.toLowerCase().includes(term))
      .filter((r) => !this.onlyOverdue || r.overdue > 0)
      .sort((a, b) => b.overdue - a.overdue || b.balance - a.balance);
  }

  get filteredInvoices(): ReceivableInvoice[] {
    const term = this.search.trim().toLowerCase();
    return this.invoices
      .filter((i) => !term || `${i.invoiceNumber} ${i.ncf} ${i.clientName} ${i.clientDocument}`.toLowerCase().includes(term))
      .filter((i) => !this.onlyOverdue || i.daysOverdue > 0);
  }

  get filteredReceipts(): Receipt[] {
    const term = this.receiptSearch.trim().toLowerCase();
    return this.receipts.filter((r) => !term
      || `${r.number} ${r.clientName} ${r.reference} ${r.applications.map((a) => a.invoiceNumber).join(' ')}`.toLowerCase().includes(term));
  }

  get isAdmin(): boolean {
    try { return JSON.parse(localStorage.getItem('saltor.activeUser') ?? '{}').role === 'Administrador'; } catch { return false; }
  }

  // -------------------------------------------------------------------------
  // Registrar cobro
  // -------------------------------------------------------------------------
  get collectionMethods(): PaymentMethod[] { return this.paymentMethods.filter((m) => m.code !== CREDIT_PAYMENT_CODE); }

  get payableClients(): { id: number; name: string; balance: number }[] {
    const map = new Map<number, { id: number; name: string; balance: number }>();
    for (const i of this.invoices) {
      if (i.clientId == null) continue;
      const row = map.get(i.clientId) ?? { id: i.clientId, name: i.clientName, balance: 0 };
      row.balance += i.balance;
      map.set(i.clientId, row);
    }
    return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  openPayment(clientId: number | null = null): void {
    this.isPaymentOpen = true;
    this.paymentError = '';
    this.paymentDate = this.today();
    this.paymentCode = this.collectionMethods[0]?.code ?? 1;
    this.paymentReference = '';
    this.paymentNotes = '';
    this.amountReceived = null;
    this.paymentClientId = clientId;
    this.onPaymentClientChange();
  }

  closePayment(): void { this.isPaymentOpen = false; }

  onPaymentClientChange(): void {
    this.paymentRows = this.invoices
      .filter((i) => i.clientId != null && i.clientId === this.paymentClientId)
      .sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.invoiceNumber.localeCompare(b.invoiceNumber))
      .map((invoice) => ({ invoice, selected: false, amount: 0 }));
    if (this.amountReceived) this.distribute();
  }

  /** Reparte el monto recibido empezando por la factura más vieja. */
  distribute(): void {
    let remaining = this.round(Number(this.amountReceived) || 0);
    for (const row of this.paymentRows) {
      const amount = Math.min(remaining, row.invoice.balance);
      row.amount = this.round(Math.max(amount, 0));
      row.selected = row.amount > 0;
      remaining = this.round(remaining - row.amount);
    }
  }

  toggleRow(row: PaymentRow): void {
    row.amount = row.selected ? row.invoice.balance : 0;
    this.amountReceived = this.paymentTotal;
  }

  onRowAmountChange(row: PaymentRow): void {
    const amount = this.round(Math.min(Math.max(Number(row.amount) || 0, 0), row.invoice.balance));
    row.amount = amount;
    row.selected = amount > 0;
    this.amountReceived = this.paymentTotal;
  }

  get paymentTotal(): number { return this.round(this.sum(this.paymentRows.map((r) => (r.selected ? Number(r.amount) || 0 : 0)))); }
  get paymentClientBalance(): number { return this.sum(this.paymentRows.map((r) => r.invoice.balance)); }
  get unappliedAmount(): number { return this.round((Number(this.amountReceived) || 0) - this.paymentTotal); }

  async savePayment(): Promise<void> {
    this.paymentError = '';
    const applications = this.paymentRows
      .filter((r) => r.selected && Number(r.amount) > 0)
      .map((r) => ({ invoiceId: r.invoice.id, amount: this.round(Number(r.amount)) }));
    if (!this.paymentClientId) { this.paymentError = 'Seleccione el cliente.'; return; }
    if (!applications.length) { this.paymentError = 'Indique el monto a aplicar en al menos una factura.'; return; }
    if (this.unappliedAmount > 0.009) {
      this.paymentError = `Quedan ${this.money(this.unappliedAmount)} sin aplicar. El monto recibido no puede ser mayor que lo aplicado a facturas.`;
      return;
    }

    this.isSaving = true;
    try {
      const created = await this.receivables.createReceipt({
        customerId: this.paymentClientId,
        date: this.paymentDate,
        paymentCode: Number(this.paymentCode),
        reference: this.paymentReference,
        notes: this.paymentNotes,
        applications
      });
      this.isPaymentOpen = false;
      await this.load();
      const receipt = this.receipts.find((r) => r.id === created.id);
      const result = await Swal.fire({
        icon: 'success', title: `Recibo ${created.number} registrado`,
        text: `Cobro de ${this.money(applications.reduce((t, a) => t + a.amount, 0))} aplicado.`,
        showCancelButton: true, confirmButtonText: 'Imprimir recibo', cancelButtonText: 'Cerrar', confirmButtonColor: '#0f4c81'
      });
      if (result.isConfirmed && receipt) this.printReceipt(receipt);
    } catch (error) {
      this.paymentError = this.messageFrom(error, 'No se pudo registrar el cobro.');
    } finally {
      this.isSaving = false;
    }
  }

  // -------------------------------------------------------------------------
  // Anular recibo
  // -------------------------------------------------------------------------
  async voidReceipt(receipt: Receipt): Promise<void> {
    const result = await Swal.fire({
      icon: 'warning', title: `Anular recibo ${receipt.number}`,
      text: `El saldo de ${this.money(receipt.total)} volverá a las facturas de ${receipt.clientName}.`,
      input: 'text', inputLabel: 'Motivo de la anulación', inputPlaceholder: 'Ej.: cheque devuelto',
      showCancelButton: true, confirmButtonText: 'Anular recibo', cancelButtonText: 'Cancelar', confirmButtonColor: '#b42318',
      inputValidator: (value) => (value?.trim() ? undefined : 'Indique el motivo.')
    });
    if (!result.isConfirmed) return;
    try {
      await this.receivables.voidReceipt(receipt.id, String(result.value ?? ''));
      await this.load();
    } catch (error) {
      void Swal.fire({ icon: 'error', title: 'No se pudo anular', text: this.messageFrom(error, 'Intente de nuevo.') });
    }
  }

  // -------------------------------------------------------------------------
  // Impresiones
  // -------------------------------------------------------------------------
  printReceipt(receipt: Receipt): void {
    const method = this.methodName(receipt.paymentCode);
    const rows = receipt.applications.map((a) => `<tr><td>${this.esc(a.invoiceNumber)}</td><td class="n">${this.printMoney(a.amount)}</td></tr>`).join('');
    const body = `
      ${this.printHeader('RECIBO DE COBRO', receipt.number)}
      ${receipt.status === 'Anulado' ? '<p class="void">ANULADO</p>' : ''}
      <table class="meta">
        <tr><th>Fecha</th><td>${this.date(receipt.date)}</td><th>Forma de pago</th><td>${this.esc(method)}</td></tr>
        <tr><th>Cliente</th><td colspan="3">${this.esc(receipt.clientName)}</td></tr>
        ${receipt.reference ? `<tr><th>Referencia</th><td colspan="3">${this.esc(receipt.reference)}</td></tr>` : ''}
      </table>
      <table class="lines"><thead><tr><th>Factura</th><th class="n">Monto aplicado</th></tr></thead><tbody>${rows}</tbody>
        <tfoot><tr><th>Total recibido</th><th class="n">${this.printMoney(receipt.total)}</th></tr></tfoot></table>
      ${receipt.notes ? `<p class="notes">${this.esc(receipt.notes)}</p>` : ''}
      <div class="signs"><span>Recibido por: ${this.esc(receipt.userName)}</span><span>Firma del cliente</span></div>`;
    this.openPrint(`Recibo ${receipt.number}`, body);
  }

  async printStatement(clientId: number | null, clientName: string): Promise<void> {
    if (clientId == null) {
      void Swal.fire({ icon: 'info', title: 'Cliente sin ficha', text: 'Las facturas sin cliente registrado no tienen estado de cuenta.' });
      return;
    }
    try {
      const [invoices, receipts] = await Promise.all([
        this.receivables.getInvoices({ clientId, includePaid: true }),
        this.receivables.getReceipts({ clientId, limit: 1000 })
      ]);
      const creditNotes = await this.receivables.getCreditNotes(invoices.filter((i) => i.id > 0).map((i) => i.id));
      const client = this.clients.find((c) => c.id === clientId);

      const movements: Omit<StatementLine, 'balance'>[] = [
        ...invoices.map((i) => ({ date: i.date, type: i.documentType === 'Saldo anterior' || i.documentType === 'Conduce' ? i.documentType : 'Factura', document: i.invoiceNumber, detail: i.documentType === 'Saldo anterior' ? 'Deuda traída del sistema anterior' : `Vence ${this.date(i.dueDate)}${i.ncf ? ' · NCF ' + i.ncf : ''}`, charge: i.total, credit: 0 })),
        ...receipts.filter((r) => r.status === 'Activo').map((r) => ({ date: r.date, type: 'Recibo', document: r.number, detail: `${this.methodName(r.paymentCode)} · ${r.applications.map((a) => a.invoiceNumber).join(', ')}`, charge: 0, credit: r.total })),
        ...creditNotes.map((n) => ({ date: n.date, type: 'Nota de crédito', document: n.number, detail: `Factura ${invoices.find((i) => i.id === n.invoiceId)?.invoiceNumber ?? ''}`, charge: 0, credit: n.total }))
      ].sort((a, b) => a.date.localeCompare(b.date) || (a.charge ? -1 : 1));

      let balance = 0;
      const lines: StatementLine[] = movements.map((m) => { balance = this.round(balance + m.charge - m.credit); return { ...m, balance }; });
      const open = invoices.filter((i) => i.balance > 0);
      const buckets = [
        ['Por vencer', open.filter((i) => i.daysOverdue <= 0)],
        ['1-30 días', open.filter((i) => i.daysOverdue > 0 && i.daysOverdue <= 30)],
        ['31-60 días', open.filter((i) => i.daysOverdue > 30 && i.daysOverdue <= 60)],
        ['61-90 días', open.filter((i) => i.daysOverdue > 60 && i.daysOverdue <= 90)],
        ['Más de 90', open.filter((i) => i.daysOverdue > 90)]
      ] as const;

      if (this.isBuildingStatement) return;
      this.isBuildingStatement = true;
      const name = client?.name ?? clientName;
      const blob = await this.buildStatementPdf({
        clientName: name, document: client?.document ?? '', phone: client?.phone ?? '', creditLimit: client?.creditLimit ?? 0, creditDays: client?.creditDays ?? 30,
        balance: this.sum(open.map((i) => i.balance)), lines,
        buckets: buckets.map(([label, list]) => [label, this.sum(list.map((i) => i.balance))] as [string, number])
      });
      this.closeStatement();
      this.statementBlobUrl = URL.createObjectURL(blob);
      this.statementFileName = `estado-cuenta-${name.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').toLowerCase() || 'cliente'}.pdf`;
      this.statementTitle = `Estado de cuenta · ${name}`;
      this.statementPdfUrl = this.sanitizer.bypassSecurityTrustResourceUrl(this.statementBlobUrl);
    } catch (error) {
      void Swal.fire({ icon: 'error', title: 'No se pudo generar el estado de cuenta', text: this.messageFrom(error, 'Intente de nuevo.') });
    } finally {
      this.isBuildingStatement = false;
    }
  }

  // ---- Estado de cuenta en PDF, visualizado en pantalla ----------------------
  statementPdfUrl: SafeResourceUrl | null = null;
  statementTitle = '';
  isBuildingStatement = false;
  private statementBlobUrl = '';
  private statementFileName = '';

  closeStatement(): void {
    if (this.statementBlobUrl) URL.revokeObjectURL(this.statementBlobUrl);
    this.statementBlobUrl = ''; this.statementPdfUrl = null; this.statementTitle = '';
  }

  downloadStatement(): void {
    if (!this.statementBlobUrl) return;
    const link = document.createElement('a'); link.href = this.statementBlobUrl; link.download = this.statementFileName;
    document.body.appendChild(link); link.click(); link.remove();
  }

  printStatementPdf(): void {
    const frame = document.querySelector('.cxc-pdf__frame') as HTMLIFrameElement | null;
    try { frame?.contentWindow?.focus(); frame?.contentWindow?.print(); } catch { window.open(this.statementBlobUrl, '_blank'); }
  }

  private async buildStatementPdf(data: {
    clientName: string; document: string; phone: string; creditLimit: number; creditDays: number; balance: number;
    lines: StatementLine[]; buckets: [string, number][];
  }): Promise<Blob> {
    const { jsPDF } = await import('jspdf');
    const doc = new jsPDF({ unit: 'mm', format: 'letter' });
    const pageW = doc.internal.pageSize.getWidth(); const pageH = doc.internal.pageSize.getHeight();
    const left = 14; const right = pageW - 14; const width = right - left;
    const ink: [number, number, number] = [17, 24, 39]; const muted: [number, number, number] = [90, 100, 115]; const accent: [number, number, number] = [15, 76, 129]; const rule: [number, number, number] = [205, 213, 223];
    const t = (value: string, x: number, y: number, o: { size?: number; bold?: boolean; color?: [number, number, number]; align?: 'left' | 'right' | 'center'; maxWidth?: number } = {}) => {
      doc.setFont('helvetica', o.bold ? 'bold' : 'normal'); doc.setFontSize(o.size ?? 9); doc.setTextColor(...(o.color ?? ink));
      const content = o.maxWidth ? doc.splitTextToSize(value, o.maxWidth) : value;
      doc.text(content, x, y, { align: o.align ?? 'left' });
      return Array.isArray(content) ? content.length : 1;
    };
    const m = (value: number) => this.printMoney(value);

    // Encabezado
    let y = 18;
    const nameLines = t(this.company.name || 'Empresa', left, y, { size: 13, bold: true, maxWidth: 120 });
    let cy = y + 5 * nameLines;
    [this.company.rnc ? `RNC: ${this.company.rnc}` : '', this.company.address, this.company.phone ? `Tel.: ${this.company.phone}` : ''].filter(Boolean)
      .forEach((line) => { cy += 4.3 * t(line, left, cy, { size: 8.5, color: muted, maxWidth: 120 }); });
    t('ESTADO DE CUENTA', right, y, { size: 16, bold: true, color: accent, align: 'right' });
    t(`Al ${this.date(this.today())}`, right, y + 6, { size: 9, color: muted, align: 'right' });
    y = Math.max(cy, y + 10) + 2;
    doc.setDrawColor(...accent); doc.setLineWidth(0.6); doc.line(left, y, right, y); y += 7;

    // Datos del cliente
    const half = width / 2;
    const field = (label: string, value: string, x: number, yy: number, w: number, bold = false) => { t(label, x, yy, { size: 7.5, color: muted }); return t(value, x, yy + 4, { size: 9.5, bold, maxWidth: w }); };
    const top = y - 4;
    const n = field('Cliente', data.clientName, left + 3, y, half - 6, true); field('RNC / Cédula', data.document || 'N/D', left + half + 3, y, half - 6);
    y += 5 + 4.5 * n + 2;
    field('Teléfono', data.phone || 'N/D', left + 3, y, half / 2 - 4); field('Días de crédito', String(data.creditDays), left + half / 2 + 3, y, half / 2 - 4);
    field('Límite de crédito', data.creditLimit ? m(data.creditLimit) : 'Sin límite', left + half + 3, y, half / 2 - 4);
    t('Saldo actual', left + half + half / 2 + 3, y, { size: 7.5, color: muted }); t(`RD$ ${m(data.balance)}`, left + half + half / 2 + 3, y + 4.5, { size: 11, bold: true, color: data.balance > 0 ? [180, 35, 24] : ink });
    y += 11;
    doc.setDrawColor(...rule); doc.setLineWidth(0.3); doc.roundedRect(left, top, width, y - top, 1.5, 1.5); y += 13;

    // Movimientos
    const cols = [{ title: 'Fecha', w: 19, a: 'left' }, { title: 'Tipo', w: 21, a: 'left' }, { title: 'Documento', w: 24, a: 'left' }, { title: 'Detalle', w: 68, a: 'left' }, { title: 'Cargo', w: 22, a: 'right' }, { title: 'Abono', w: 22, a: 'right' }, { title: 'Saldo', w: 24, a: 'right' }] as { title: string; w: number; a: 'left' | 'right' }[];
    const scale = width / cols.reduce((s, c) => s + c.w, 0); cols.forEach((c) => c.w *= scale);
    const header = () => {
      doc.setFillColor(...accent); doc.rect(left, y - 4.5, width, 7, 'F');
      let x = left; cols.forEach((c) => { t(c.title, c.a === 'right' ? x + c.w - 2 : x + 2, y, { size: 8.5, bold: true, color: [255, 255, 255], align: c.a }); x += c.w; }); y += 6;
    };
    t('MOVIMIENTOS', left, y - 6, { size: 9, bold: true, color: accent });
    header();
    if (!data.lines.length) { t('Sin movimientos a crédito.', left + 2, y, { size: 9, color: muted }); y += 7; }
    data.lines.forEach((l, i) => {
      doc.setFont('helvetica', 'normal'); doc.setFontSize(8.5);
      const detail = doc.splitTextToSize(l.detail || '', cols[3].w - 4) as string[];
      const h = Math.max(1, detail.length) * 4 + 2.5;
      if (y + h > pageH - 20) { doc.addPage(); y = 18; header(); }
      if (i % 2 === 1) { doc.setFillColor(244, 247, 251); doc.rect(left, y - 4, width, h, 'F'); }
      const vals = [this.date(l.date), l.type, l.document, '', l.charge ? m(l.charge) : '', l.credit ? m(l.credit) : '', m(l.balance)];
      let x = left;
      cols.forEach((c, ci) => {
        if (ci === 3) { doc.setFont('helvetica', 'normal'); doc.setFontSize(8.5); doc.setTextColor(...ink); doc.text(detail, x + 2, y); }
        else t(vals[ci], c.a === 'right' ? x + c.w - 2 : x + 2, y, { size: 8.5, bold: ci === 6, align: c.a });
        x += c.w;
      });
      y += h;
    });
    doc.setDrawColor(...rule); doc.line(left, y - 2.5, right, y - 2.5);

    // Antigüedad del saldo
    if (y + 30 > pageH - 20) { doc.addPage(); y = 18; }
    y += 8; t('ANTIGÜEDAD DEL SALDO', left, y, { size: 9, bold: true, color: accent }); y += 3;
    const buckets = [...data.buckets, ['Total', data.balance] as [string, number]];
    const bw = width / buckets.length;
    buckets.forEach(([label, value], i) => {
      const x = left + i * bw; const total = i === buckets.length - 1;
      doc.setFillColor(...(total ? accent : [238, 244, 251] as [number, number, number])); doc.rect(x + 0.5, y, bw - 1, 16, 'F');
      t(label, x + bw / 2, y + 6, { size: 8, color: total ? [255, 255, 255] : muted, align: 'center' });
      t(m(value), x + bw / 2, y + 12, { size: 10, bold: true, color: total ? [255, 255, 255] : ink, align: 'center' });
    });

    const pages = doc.getNumberOfPages();
    for (let p = 1; p <= pages; p += 1) {
      doc.setPage(p); doc.setDrawColor(...rule); doc.setLineWidth(0.3); doc.line(left, pageH - 12, right, pageH - 12);
      t(`${this.company.name || ''} · Estado de cuenta de ${data.clientName}`, left, pageH - 7.5, { size: 7.5, color: muted, maxWidth: width - 30 });
      t(`Página ${p} de ${pages}`, right, pageH - 7.5, { size: 7.5, color: muted, align: 'right' });
    }
    return doc.output('blob');
  }

  // -------------------------------------------------------------------------
  // Utilidades
  // -------------------------------------------------------------------------
  methodName(code: number): string { return this.paymentMethods.find((m) => m.code === code)?.description ?? `Forma ${code}`; }
  money(value: number): string { return new Intl.NumberFormat('es-DO', { style: 'currency', currency: 'DOP' }).format(value || 0); }
  private printMoney(value: number): string { return new Intl.NumberFormat('es-DO', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value || 0); }
  date(value: string): string { if (!value) return ''; const [y, m, d] = value.slice(0, 10).split('-'); return `${d}/${m}/${y}`; }
  overdueLabel(days: number): string { return days <= 0 ? 'Al día' : `${days} día${days === 1 ? '' : 's'}`; }

  private async loadCompany(): Promise<void> {
    try {
      const companyId = JSON.parse(localStorage.getItem('saltor.activeUser') ?? '{}').companyId;
      const { data } = await this.supabase.client.from('empresas').select('nombre_comercial, razon_social, rnc, direccion, telefono').eq('id', companyId).maybeSingle();
      if (data) this.company = { name: data.razon_social || data.nombre_comercial || '', rnc: data.rnc ?? '', address: data.direccion ?? '', phone: data.telefono ?? '' };
    } catch { /* la impresión usa lo que haya */ }
  }

  private printHeader(title: string, subtitle: string): string {
    return `<header><div><h1>${this.esc(this.company.name || 'Empresa')}</h1>
      <p>${this.company.rnc ? 'RNC ' + this.esc(this.company.rnc) : ''}${this.company.address ? ' · ' + this.esc(this.company.address) : ''}${this.company.phone ? ' · ' + this.esc(this.company.phone) : ''}</p></div>
      <div class="doc"><strong>${title}</strong><span>${this.esc(subtitle)}</span></div></header>`;
  }

  private openPrint(title: string, body: string): void {
    const win = window.open('', '_blank', 'width=900,height=900');
    if (!win) { void Swal.fire({ icon: 'warning', title: 'Ventana bloqueada', text: 'Permita las ventanas emergentes para imprimir.' }); return; }
    win.document.write(`<!doctype html><html lang="es"><head><meta charset="utf-8"><title>${this.esc(title)}</title><style>
      body{font:13px Arial,sans-serif;color:#111;margin:28px}header{display:flex;justify-content:space-between;gap:20px;border-bottom:2px solid #0f4c81;padding-bottom:10px;margin-bottom:16px}
      h1{font-size:18px;margin:0 0 4px}header p{margin:0;color:#555}.doc{text-align:right}.doc strong{display:block;font-size:16px;color:#0f4c81}.doc span{color:#555}
      table{width:100%;border-collapse:collapse;margin-bottom:16px}.meta th{text-align:left;width:16%;color:#555;font-weight:600;padding:4px 6px}.meta td{padding:4px 6px}
      .lines th,.lines td{border-bottom:1px solid #ddd;padding:6px;text-align:left}.lines thead th{background:#eef4fb}.lines tfoot th{font-size:14px}.n{text-align:right!important}
      h3{font-size:14px;margin:18px 0 6px}.notes{color:#444}.void{color:#b42318;font-size:22px;font-weight:800;text-align:center;border:2px solid #b42318;padding:6px}
      .signs{display:flex;justify-content:space-between;margin-top:60px}.signs span{border-top:1px solid #333;padding-top:6px;width:40%;text-align:center}
      @media print{body{margin:12mm}}</style></head><body>${body}<script>window.onload=()=>window.print()<\/script></body></html>`);
    win.document.close();
  }

  private today(): string {
    const now = new Date();
    return new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  }

  private sum(values: number[]): number { return this.round(values.reduce((t, v) => t + (Number(v) || 0), 0)); }
  private round(value: number): number { return Math.round((value + Number.EPSILON) * 100) / 100; }
  private esc(value: string): string { return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string)); }
  private messageFrom(error: unknown, fallback: string): string {
    const message = (error as { message?: string })?.message;
    return message && message.trim() ? message : fallback;
  }
}
