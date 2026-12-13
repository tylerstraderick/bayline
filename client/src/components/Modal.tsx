import { useEffect, useId, type FormEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

/**
 * A dialog form over the page (the shared .modal styles). Closes on Escape or a click on the backdrop.
 * Portalled to <body> so page-specific styles don't leak into it.
 */
export function ModalForm({
  title,
  intro,
  onClose,
  onSubmit,
  className = '',
  children,
}: {
  title: string;
  intro?: ReactNode;
  onClose: () => void;
  onSubmit: () => void;
  className?: string;
  children: ReactNode;
}) {
  const titleId = useId();
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => event.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return createPortal(
    <div className="modal-back open" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <form
        className={`modal booking-modal ${className}`.trim()}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          onSubmit();
        }}
      >
        <div className="modal-head">
          <h2 id={titleId}>{title}</h2>
          <button type="button" className="modal-close" aria-label="Close" onClick={onClose}>
            ×
          </button>
        </div>
        {intro && <p className="hint">{intro}</p>}
        {children}
      </form>
    </div>,
    document.body,
  );
}
