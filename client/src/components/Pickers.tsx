import { useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { CustomerLookupResult, VehicleLookupResult } from '../../../shared/api';
import { api } from '../api';

/** `value`, but only after it has stopped changing for `delay` ms (for search-as-you-type). */
export function useDebouncedValue<T>(value: T, delay = 200): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), delay);
    return () => window.clearTimeout(timer);
  }, [value, delay]);
  return debounced;
}

/** "ab12 cde" -> "AB12CDE" (registrations compare ignoring spaces and case, as on the server). */
export function normaliseRegistration(value: string): string {
  return value.replace(/\s+/g, '').toUpperCase();
}

interface ComboboxProps<T> {
  label: string;
  placeholder: string;
  query: string;
  onQueryChange: (query: string) => void;
  results: T[] | undefined;
  loading: boolean;
  getKey: (item: T) => number;
  renderItem: (item: T) => ReactNode;
  onSelect: (item: T) => void;
  /** Shown under the results, e.g. "+ Register a new vehicle". */
  footer?: ReactNode;
  emptyText: string;
  autoFocus?: boolean;
  error?: string;
}

/** Accessible search-as-you-type combobox (WAI-ARIA combobox + listbox pattern, arrow keys and Enter). */
function Combobox<T>(props: ComboboxProps<T>) {
  const { label, placeholder, query, onQueryChange, results, loading, getKey, renderItem, onSelect, footer, emptyText, autoFocus, error } = props;
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const wrapper = useRef<HTMLDivElement>(null);
  const items = results ?? [];
  const showList = open && query.trim().length > 0;

  useEffect(() => setActive(0), [results]);
  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => {
      if (!wrapper.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);

  const choose = (item: T) => {
    onSelect(item);
    setOpen(false);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setOpen(true);
      setActive((index) => Math.min(index + 1, Math.max(items.length - 1, 0)));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActive((index) => Math.max(index - 1, 0));
    } else if (event.key === 'Enter' && showList && items[active]) {
      event.preventDefault(); // don't submit the booking form
      choose(items[active]);
    } else if (event.key === 'Escape' && showList) {
      event.stopPropagation(); // close the list, not the modal
      setOpen(false);
    }
  };

  return (
    <div className="picker" ref={wrapper}>
      <label className={error ? 'has-error' : undefined}>
        <span className="field-label">{label}</span>
        <input
          role="combobox"
          aria-expanded={showList}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={showList && items[active] ? `${listId}-${getKey(items[active])}` : undefined}
          autoComplete="off"
          autoFocus={autoFocus}
          placeholder={placeholder}
          value={query}
          onChange={(event) => {
            onQueryChange(event.target.value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={onKeyDown}
        />
        {error && <span className="field-error">{error}</span>}
      </label>
      {showList && (
        <div className="picker-results">
          <ul id={listId} role="listbox" aria-label={`${label} results`}>
            {items.map((item, index) => (
              <li
                key={getKey(item)}
                id={`${listId}-${getKey(item)}`}
                role="option"
                aria-selected={index === active}
                className={index === active ? 'active' : undefined}
                onMouseEnter={() => setActive(index)}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => choose(item)}
              >
                {renderItem(item)}
              </li>
            ))}
          </ul>
          {!items.length && <p className="picker-empty">{loading ? 'Searching…' : emptyText}</p>}
          {footer && <div className="picker-footer">{footer}</div>}
        </div>
      )}
    </div>
  );
}

export function VehiclePicker({
  onSelect,
  onRegisterNew,
  error,
  autoFocus,
}: {
  onSelect: (vehicle: VehicleLookupResult) => void;
  /** Called with what was typed, so it can prefill the new-vehicle form. Omit to hide the option. */
  onRegisterNew?: (typed: string) => void;
  error?: string;
  autoFocus?: boolean;
}) {
  const [query, setQuery] = useState('');
  const term = useDebouncedValue(query.trim());
  const lookup = useQuery({
    queryKey: ['vehicles', 'lookup', term],
    queryFn: () => api.get<{ rows: VehicleLookupResult[] }>(`/vehicles/lookup?q=${encodeURIComponent(term)}`),
    enabled: term.length > 0,
    staleTime: 10_000,
  });
  return (
    <Combobox
      label="Find vehicle"
      placeholder="Registration, make, or owner name/phone"
      query={query}
      onQueryChange={setQuery}
      results={term ? lookup.data?.rows : []}
      loading={lookup.isFetching || term !== query.trim()}
      getKey={(vehicle) => vehicle.id}
      onSelect={onSelect}
      autoFocus={autoFocus}
      error={error}
      emptyText="No vehicles found."
      renderItem={(vehicle) => (
        <>
          <mark className="plate">{vehicle.registration}</mark>
          <span>
            <b>{vehicle.make_model}</b>
            <small>
              {vehicle.customer_name}
              {vehicle.customer_phone && ` · ${vehicle.customer_phone}`}
            </small>
          </span>
        </>
      )}
      footer={
        onRegisterNew && (
          <button type="button" className="link-button" onClick={() => onRegisterNew(query)}>
            + Register a new vehicle{query.trim() && ` (${query.trim().toUpperCase()})`}
          </button>
        )
      }
    />
  );
}

export function CustomerPicker({
  query,
  onQueryChange,
  onSelect,
  error,
  label = 'Owner',
  placeholder = "Search customers, or type a new customer's name",
  emptyText = 'No existing customer matches. A new customer will be created.',
}: {
  query: string;
  onQueryChange: (query: string) => void;
  onSelect: (customer: CustomerLookupResult) => void;
  error?: string;
  label?: string;
  placeholder?: string;
  emptyText?: string;
}) {
  const term = useDebouncedValue(query.trim());
  const lookup = useQuery({
    queryKey: ['customers', 'lookup', term],
    queryFn: () => api.get<{ rows: CustomerLookupResult[] }>(`/customers/lookup?q=${encodeURIComponent(term)}`),
    enabled: term.length > 0,
    staleTime: 10_000,
  });
  return (
    <Combobox
      label={label}
      placeholder={placeholder}
      query={query}
      onQueryChange={onQueryChange}
      results={term ? lookup.data?.rows : []}
      loading={lookup.isFetching || term !== query.trim()}
      getKey={(customer) => customer.id}
      onSelect={onSelect}
      error={error}
      emptyText={emptyText}
      renderItem={(customer) => (
        <span>
          <b>{customer.full_name}</b>
          <small>
            {[customer.phone, customer.email, `${customer.vehicles} vehicle${customer.vehicles === 1 ? '' : 's'}`].filter(Boolean).join(' · ')}
          </small>
        </span>
      )}
    />
  );
}
