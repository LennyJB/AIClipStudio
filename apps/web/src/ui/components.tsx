/**
 * Composants réutilisables du système de design. Mêmes règles visuelles partout (jetons de
 * `theme.css`, classes de `components.css`) ; aucun état métier ici.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type AnchorHTMLAttributes,
  type ButtonHTMLAttributes,
  type ReactNode,
} from 'react';
import { Icon, type IconName } from './Icon';

const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(' ');

/* ------------------------------ Boutons ------------------------------ */

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';

interface ButtonOwnProps {
  variant?: ButtonVariant;
  size?: 'sm' | 'md' | 'lg';
  icon?: IconName;
  /** Chargement : bouton désactivé, indicateur affiché, libellé conservé. */
  loading?: boolean;
}

export function Button({
  variant = 'secondary',
  size = 'md',
  icon,
  loading = false,
  className,
  children,
  disabled,
  type = 'button',
  ...rest
}: ButtonOwnProps & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type={type}
      className={cx('btn', `btn-${variant}`, size !== 'md' && `btn-${size}`, className)}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      {...rest}
    >
      {loading ? <Spinner /> : icon ? <Icon name={icon} size={size === 'sm' ? 15 : 17} /> : null}
      {children}
    </button>
  );
}

/** Lien présenté comme un bouton (navigation). */
export function ButtonLink({
  variant = 'secondary',
  size = 'md',
  icon,
  className,
  children,
  ...rest
}: Omit<ButtonOwnProps, 'loading'> & AnchorHTMLAttributes<HTMLAnchorElement>) {
  return (
    <a className={cx('btn', `btn-${variant}`, size !== 'md' && `btn-${size}`, className)} {...rest}>
      {icon && <Icon name={icon} size={size === 'sm' ? 15 : 17} />}
      {children}
    </a>
  );
}

export function IconButton({
  icon,
  label,
  className,
  ...rest
}: { icon: IconName; label: string } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      className={cx('icon-btn', className)}
      aria-label={label}
      title={label}
      {...rest}
    >
      <Icon name={icon} />
    </button>
  );
}

export function Spinner({ size = 14 }: { size?: number }) {
  return <span className="spinner" style={{ width: size, height: size }} aria-hidden="true" />;
}

/* ------------------------------ Badges ------------------------------- */

export type Tone = 'neutral' | 'accent' | 'info' | 'ok' | 'warn' | 'danger';

export function Badge({
  tone = 'neutral',
  dot = false,
  pulse = false,
  children,
  className,
  title,
}: {
  tone?: Tone;
  dot?: boolean;
  pulse?: boolean;
  children: ReactNode;
  className?: string;
  title?: string;
}) {
  return (
    <span className={cx('ui-badge', `tone-${tone}`, className)} title={title}>
      {dot && <span className={cx('ui-dot', pulse && 'pulse')} aria-hidden="true" />}
      {children}
    </span>
  );
}

/* ------------------------- Barre de progression ---------------------- */

export function ProgressBar({
  value,
  label,
  tone = 'accent',
  showValue = false,
  className,
}: {
  /** 0..1 ; null : progression inconnue (animation indéterminée). */
  value: number | null;
  label: string;
  tone?: Tone;
  showValue?: boolean;
  className?: string;
}) {
  const pct = value === null ? null : Math.round(Math.max(0, Math.min(1, value)) * 100);
  return (
    <div className={cx('ui-progress-wrap', className)}>
      <div
        className={cx('ui-progress', `tone-${tone}`, pct === null && 'indeterminate')}
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        {...(pct !== null ? { 'aria-valuenow': pct } : {})}
      >
        <span style={pct === null ? undefined : { width: `${pct}%` }} />
      </div>
      {showValue && pct !== null && <span className="ui-progress-value">{pct} %</span>}
    </div>
  );
}

/* ------------------------------ Panneaux ------------------------------ */

export function Panel({
  title,
  subtitle,
  icon,
  actions,
  children,
  className,
  flush = false,
  ...rest
}: {
  title?: ReactNode;
  subtitle?: ReactNode;
  icon?: IconName;
  actions?: ReactNode;
  children?: ReactNode;
  className?: string;
  /** Corps sans marge intérieure (tableaux, listes pleine largeur). */
  flush?: boolean;
  'aria-label'?: string;
  'data-testid'?: string;
}) {
  return (
    <section className={cx('panel', className)} {...rest}>
      {(title || actions) && (
        <header className="panel-header">
          <div className="panel-title">
            {icon && <Icon name={icon} />}
            <div>
              {title && <h2>{title}</h2>}
              {subtitle && <p className="panel-subtitle">{subtitle}</p>}
            </div>
          </div>
          {actions && <div className="panel-actions">{actions}</div>}
        </header>
      )}
      <div className={cx('panel-body', flush && 'flush')}>{children}</div>
    </section>
  );
}

/** Ligne « libellé : valeur » compacte (fiches, résumés). */
export function Facts({ items }: { items: { label: string; value: ReactNode }[] }) {
  return (
    <dl className="facts">
      {items.map((i) => (
        <div key={i.label}>
          <dt>{i.label}</dt>
          <dd>{i.value}</dd>
        </div>
      ))}
    </dl>
  );
}

/* --------------------------- Messages d'état -------------------------- */

export function Callout({
  tone = 'info',
  title,
  children,
  icon,
  role,
  className,
}: {
  tone?: Exclude<Tone, 'neutral' | 'accent'>;
  title?: ReactNode;
  children?: ReactNode;
  icon?: IconName;
  role?: 'alert' | 'status';
  className?: string;
}) {
  const fallback: Record<string, IconName> = {
    info: 'info',
    ok: 'check',
    warn: 'alert',
    danger: 'alert',
  };
  return (
    <div className={cx('ui-callout', `tone-${tone}`, className)} role={role}>
      <Icon name={icon ?? fallback[tone]!} />
      <div>
        {title && <strong className="ui-callout-title">{title}</strong>}
        {children}
      </div>
    </div>
  );
}

export function EmptyState({
  icon = 'info',
  title,
  children,
  action,
}: {
  icon?: IconName;
  title: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="empty-state">
      <span className="empty-icon">
        <Icon name={icon} size={22} />
      </span>
      <h3>{title}</h3>
      {children && <div className="empty-body">{children}</div>}
      {action && <div className="empty-action">{action}</div>}
    </div>
  );
}

export function Skeleton({
  lines = 3,
  height,
}: {
  lines?: number;
  /** Hauteur d'un bloc unique (au lieu de lignes de texte). */
  height?: number;
}) {
  if (height) return <div className="skeleton" style={{ height }} aria-hidden="true" />;
  return (
    <div className="skeleton-lines" aria-busy="true" aria-label="Chargement">
      {Array.from({ length: lines }, (_, i) => (
        <div key={i} className="skeleton" style={{ width: `${90 - i * 15}%` }} />
      ))}
    </div>
  );
}

/* ------------------------------ Infobulle ----------------------------- */

export function Tooltip({
  label,
  children,
  side = 'top',
}: {
  label: string;
  children: ReactNode;
  side?: 'top' | 'right' | 'bottom';
}) {
  const id = useId();
  return (
    <span className={cx('tooltip', `tooltip-${side}`)} aria-describedby={id}>
      {children}
      <span role="tooltip" id={id} className="tooltip-bubble">
        {label}
      </span>
    </span>
  );
}

/* -------------------------------- Champs ------------------------------- */

export function Field({
  label,
  hint,
  error,
  children,
  inline = false,
}: {
  label: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  children: ReactNode;
  inline?: boolean;
}) {
  return (
    <label className={cx('field', inline && 'field-inline')}>
      <span className="field-label">{label}</span>
      {children}
      {hint && !error && <span className="field-hint">{hint}</span>}
      {error && <span className="field-error">{error}</span>}
    </label>
  );
}

/* -------------------------------- Modale ------------------------------- */

export function Modal({
  title,
  children,
  onClose,
  footer,
  tone,
  width = 520,
}: {
  title: ReactNode;
  children: ReactNode;
  onClose: () => void;
  footer?: ReactNode;
  tone?: 'danger';
  width?: number;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    const first = ref.current?.querySelector<HTMLElement>(
      'input, select, textarea, button:not([data-close])',
    );
    first?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      prev?.focus?.();
    };
  }, [onClose]);
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        ref={ref}
        className={cx('modal', tone && `modal-${tone}`)}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        style={{ width }}
      >
        <header className="modal-header">
          <h2 id={titleId}>{title}</h2>
          <IconButton icon="x" label="Fermer" onClick={onClose} data-close />
        </header>
        <div className="modal-body">{children}</div>
        {footer && <footer className="modal-footer">{footer}</footer>}
      </div>
    </div>
  );
}

/* ---------------------------- Notifications ---------------------------- */

interface Toast {
  id: number;
  tone: Exclude<Tone, 'neutral' | 'accent'>;
  message: ReactNode;
}

const ToastContext = createContext<(t: Omit<Toast, 'id'>) => void>(() => {});

/** Notifications éphémères (en bas à droite), annoncées aux lecteurs d'écran. */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const next = useRef(1);
  const push = useCallback((t: Omit<Toast, 'id'>) => {
    const id = next.current++;
    setToasts((l) => [...l.slice(-3), { ...t, id }]);
    setTimeout(
      () => setToasts((l) => l.filter((x) => x.id !== id)),
      t.tone === 'danger' ? 9000 : 5000,
    );
  }, []);
  return (
    <ToastContext.Provider value={push}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={cx('toast', `tone-${t.tone}`)}>
            <Icon name={t.tone === 'ok' ? 'check' : t.tone === 'info' ? 'info' : 'alert'} />
            <span>{t.message}</span>
            <IconButton
              icon="x"
              label="Fermer la notification"
              onClick={() => setToasts((l) => l.filter((x) => x.id !== t.id))}
            />
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export const useToast = () => useContext(ToastContext);

/* -------------------------------- Onglets ------------------------------- */

export function Tabs<T extends string>({
  value,
  onChange,
  items,
  label,
}: {
  value: T;
  onChange: (v: T) => void;
  items: { value: T; label: ReactNode; count?: number }[];
  label: string;
}) {
  return (
    <div className="ui-tabs" role="tablist" aria-label={label}>
      {items.map((i) => (
        <button
          key={i.value}
          type="button"
          role="tab"
          aria-selected={value === i.value}
          className={cx('ui-tab', value === i.value && 'active')}
          onClick={() => onChange(i.value)}
        >
          {i.label}
          {i.count !== undefined && <span className="ui-tab-count">{i.count}</span>}
        </button>
      ))}
    </div>
  );
}

/** Mémorise un booléen par clé dans le navigateur (préférences d'affichage seulement). */
export function usePersistentState<T>(key: string, initial: T) {
  const [value, setValue] = useState<T>(() => {
    try {
      const raw = window.localStorage.getItem(key);
      return raw === null ? initial : (JSON.parse(raw) as T);
    } catch {
      return initial;
    }
  });
  const set = useCallback(
    (v: T) => {
      setValue(v);
      try {
        window.localStorage.setItem(key, JSON.stringify(v));
      } catch {
        // stockage indisponible : préférence non mémorisée, sans conséquence
      }
    },
    [key],
  );
  return useMemo(() => [value, set] as const, [value, set]);
}
