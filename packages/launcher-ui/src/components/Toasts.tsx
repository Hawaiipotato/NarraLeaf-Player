export type ToastItem = {
    id: number;
    kind: "info" | "success" | "error";
    message: string;
};

export function Toasts(props: { items: ToastItem[]; onDismiss: (id: number) => void }) {
    return (
        <div className="toasts" role="status" aria-live="polite">
            {props.items.map(item => (
                <button
                    key={item.id}
                    type="button"
                    className={`toast toast-${item.kind}`}
                    onClick={() => props.onDismiss(item.id)}
                >
                    {item.message}
                </button>
            ))}
        </div>
    );
}
