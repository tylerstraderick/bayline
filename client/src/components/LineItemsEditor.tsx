import { ESTIMATE_ITEM_TYPES, humanise, lineTotals, type EstimateItemType } from '../../../shared/domain';
import { money } from '../format';
import { Field, fieldError } from './common';

/** A line as edited in a form: numbers kept as strings so fields can be blank while typing. */
export interface DraftLine {
  key: number;
  item_type?: EstimateItemType;
  description: string;
  quantity: string;
  unit_price: string;
  vat_rate: string;
}

let nextKey = 1;

export function toDraftLine(line: { item_type?: EstimateItemType; description: string; quantity: number; unit_price: number; vat_rate: number }): DraftLine {
  return {
    key: nextKey++,
    item_type: line.item_type,
    description: line.description,
    quantity: String(line.quantity),
    unit_price: String(line.unit_price),
    vat_rate: String(line.vat_rate),
  };
}

export function blankLine(withType: boolean): DraftLine {
  return toDraftLine({ item_type: withType ? 'part' : undefined, description: '', quantity: 1, unit_price: 0, vat_rate: 20 });
}

/** Lines ready to send to the API (form keys dropped). */
export function linesForApi(lines: DraftLine[]) {
  return lines.map(({ key: _key, item_type, ...line }) => (item_type ? { item_type, ...line } : line));
}

export function draftTotals(lines: DraftLine[]) {
  return lineTotals(
    lines.map((line) => ({ quantity: Number(line.quantity) || 0, unit_price: Number(line.unit_price) || 0, vat_rate: Number(line.vat_rate) || 0 })),
  );
}

/**
 * Editable labour/parts lines with live totals. Shared by the estimate editor and draft invoices.
 * Pass `withType` to show the labour/part/other column (estimates only).
 */
export function LineItemsEditor({
  lines,
  onChange,
  error,
  withType = false,
  minLines = 0,
}: {
  lines: DraftLine[];
  onChange: (lines: DraftLine[]) => void;
  error: unknown;
  withType?: boolean;
  minLines?: number;
}) {
  const update = (key: number, field: keyof Omit<DraftLine, 'key'>, value: string) =>
    onChange(lines.map((line) => (line.key === key ? { ...line, [field]: value } : line)));
  const totals = draftTotals(lines);

  return (
    <section className="line-editor" aria-labelledby="line-editor-title">
      <header>
        <h3 id="line-editor-title">Labour and parts</h3>
        <span>{lines.length === 1 ? '1 line' : `${lines.length} lines`}</span>
      </header>
      <div className={`estimate-lines${withType ? '' : ' no-type'}`} role="group" aria-label="Lines">
        <div className="estimate-line estimate-line-head" aria-hidden="true">
          <span>Description</span>
          {withType && <span className="line-type">Type</span>}
          <span>Qty</span>
          <span>Unit price</span>
          <span>VAT %</span>
          <span className="line-net">Net</span>
          <span />
        </div>
        {lines.map((line, index) => (
          <div className="estimate-line" key={line.key}>
            <Field label={`Line ${index + 1} description`} error={fieldError(error, `items.${index}.description`)}>
              <input
                value={line.description}
                placeholder="e.g. Front brake pads"
                onChange={(event) => update(line.key, 'description', event.target.value)}
                required
                maxLength={255}
              />
            </Field>
            {withType && (
              <Field label="Type">
                <select value={line.item_type} onChange={(event) => update(line.key, 'item_type', event.target.value)}>
                  {ESTIMATE_ITEM_TYPES.map((type) => (
                    <option key={type} value={type}>
                      {humanise(type)}
                    </option>
                  ))}
                </select>
              </Field>
            )}
            <Field label="Qty" error={fieldError(error, `items.${index}.quantity`)}>
              <input type="number" inputMode="decimal" min="0.01" step="0.01" value={line.quantity} onChange={(event) => update(line.key, 'quantity', event.target.value)} required />
            </Field>
            <Field label="Unit price (GBP)" error={fieldError(error, `items.${index}.unit_price`)}>
              <span className="money-input">
                <i aria-hidden="true">£</i>
                <input type="number" inputMode="decimal" min="0" step="0.01" value={line.unit_price} onChange={(event) => update(line.key, 'unit_price', event.target.value)} required />
              </span>
            </Field>
            <Field label="VAT %" error={fieldError(error, `items.${index}.vat_rate`)}>
              <input type="number" inputMode="decimal" min="0" max="100" step="0.01" value={line.vat_rate} onChange={(event) => update(line.key, 'vat_rate', event.target.value)} required />
            </Field>
            <output className="line-net" aria-label={`Line ${index + 1} net`}>
              £{money((Number(line.quantity) || 0) * (Number(line.unit_price) || 0))}
            </output>
            <button
              type="button"
              className="line-remove"
              aria-label={`Remove line ${index + 1}`}
              title="Remove line"
              disabled={lines.length <= minLines}
              onClick={() => onChange(lines.filter((item) => item.key !== line.key))}
            >
              ×
            </button>
          </div>
        ))}
        {!lines.length && <p className="lines-empty">No lines yet. Add the labour and parts you are charging for.</p>}
        {fieldError(error, 'items') && <span className="field-error">{fieldError(error, 'items')}</span>}
      </div>
      <footer>
        <button type="button" className="line-add" onClick={() => onChange([...lines, blankLine(withType)])}>
          + Add line
        </button>
        <dl className="line-totals">
          <dt>Subtotal</dt>
          <dd>£{money(totals.subtotal)}</dd>
          <dt>VAT</dt>
          <dd>£{money(totals.vat)}</dd>
          <dt>Total</dt>
          <dd>£{money(totals.total)}</dd>
        </dl>
      </footer>
    </section>
  );
}
