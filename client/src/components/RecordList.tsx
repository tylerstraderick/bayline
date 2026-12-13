import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { api, ApiError } from '../api';
import { useSession } from '../session';
import { EmptyState } from './common';
import { useNavigateWithFlash } from './Flash';

export interface Column<Row> {
  label: string;
  /** Cell content. The first column always links to the record. */
  render: (row: Row) => ReactNode;
  /** Text matched by the search box (defaults to nothing for this column). */
  text?: (row: Row) => string;
}

interface RecordListProps<Row extends { id: number }> {
  title: string;
  rows: Row[];
  columns: Column<Row>[];
  /** e.g. "/customers" — records at /customers/:id, edit at /customers/:id/edit, create at /customers/new. */
  basePath: string;
  /** API collection for deletes, e.g. "/customers". */
  apiPath: string;
  queryKey: readonly unknown[];
  createLabel: string;
  /** Where the create button goes (default `${basePath}/new`). */
  createTo?: string;
  emptyCopy: string;
}

/** Searchable index table (port of includes/list-page.php render_list_page()). */
export function RecordList<Row extends { id: number }>(props: RecordListProps<Row>) {
  const { title, rows, columns, basePath, createLabel, emptyCopy } = props;
  const createTo = props.createTo ?? `${basePath}/new`;
  const { company } = useSession();
  const [query, setQuery] = useState('');

  const visible = useMemo(() => {
    const term = query.trim().toLowerCase();
    if (!term) return rows;
    return rows.filter((row) => columns.some((column) => column.text?.(row).toLowerCase().includes(term)));
  }, [rows, columns, query]);

  return (
    <>
      <section className="content-head">
        <p>
          Manage {title.toLowerCase()} for {company.name}.
        </p>
        <Link className="primary button-link" to={createTo}>
          {createLabel}
        </Link>
      </section>
      <section className="panel records">
        <div className="record-tools">
          <label>
            Search{' '}
            <input type="search" placeholder={`Search ${title.toLowerCase()}`} value={query} onChange={(event) => setQuery(event.target.value)} />
          </label>
        </div>
        {!rows.length ? (
          <EmptyState title={`No ${title.toLowerCase()} yet`} copy={emptyCopy} action={{ label: createLabel, to: createTo }} />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  {columns.map((column) => (
                    <th key={column.label}>{column.label}</th>
                  ))}
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((row) => (
                  <tr key={row.id}>
                    {columns.map((column, index) => (
                      <td key={column.label}>
                        {index === 0 ? (
                          <Link className="record-name" to={`${basePath}/${row.id}`}>
                            {column.render(row)}
                          </Link>
                        ) : (
                          column.render(row)
                        )}
                      </td>
                    ))}
                    <td>
                      <div className="table-actions">
                        <Link to={`${basePath}/${row.id}`}>View</Link>
                        <Link to={`${basePath}/${row.id}/edit`}>Edit</Link>
                        {company.role === 'owner' && <DeleteButton {...props} id={row.id} />}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}

function DeleteButton({ id, apiPath, basePath, queryKey }: { id: number; apiPath: string; basePath: string; queryKey: readonly unknown[] }) {
  const queryClient = useQueryClient();
  const navigateWithFlash = useNavigateWithFlash();
  const remove = useMutation({
    mutationFn: () => api.delete(`${apiPath}/${id}`),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey });
      navigateWithFlash(basePath, 'success', 'Record deleted successfully.');
    },
    onError: (error) => {
      navigateWithFlash(basePath, 'error', error instanceof ApiError ? error.message : 'The record could not be deleted.');
    },
  });
  return (
    <button
      type="button"
      disabled={remove.isPending}
      onClick={() => {
        if (window.confirm('Delete this record? This cannot be undone.')) remove.mutate();
      }}
    >
      Delete
    </button>
  );
}
