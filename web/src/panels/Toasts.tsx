import { useDoc } from '../sync';
import { Icon } from '../icons';

/** Transient notifications (saves, runs, agent edits), bottom centre. */
export function Toasts() {
  const toasts = useDoc((s) => s.toasts);
  if (!toasts.length) return null;
  return (
    <div className="st-toasts">
      {toasts.map((t) => (
        <div key={t.id} className={`st-toast st-toast-${t.level}`}>
          {t.level === 'success' ? <Icon name="check" size={14} /> : t.level === 'error' ? <Icon name="x" size={14} /> : <Icon name="sparkle" size={14} />}
          {t.text}
        </div>
      ))}
    </div>
  );
}
