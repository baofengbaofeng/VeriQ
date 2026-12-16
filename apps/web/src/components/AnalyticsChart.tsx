import { lazy, Suspense, type ReactNode } from "react";
import { collectionPeriods, type CollectionPeriod } from "./collection-periods";
import { tx, withoutFinalPeriod } from "../i18n/locale";
import type { AnalyticsPlotProps } from "./AnalyticsPlot";
import { Spinner } from "./Spinner";
import "./analytics-chart.css";

const AnalyticsPlot = lazy(() => import("./AnalyticsPlot"));

type Props = AnalyticsPlotProps & {
    title: string;
    description?: string;
    periodLabel: string;
    period: CollectionPeriod | null;
    onPeriodChange: (value: CollectionPeriod) => void;
    emptyMessage: string;
    empty?: boolean;
    loading?: boolean;
    error?: ReactNode;
    footer?: ReactNode;
};

/**
 * Keep the time selector and plot in place through loading, empty and error states.
 */
export function AnalyticsChart({
    title,
    description,
    periodLabel,
    period,
    onPeriodChange,
    emptyMessage,
    empty,
    loading,
    error,
    footer,
    ...plot
}: Props) {
    const pending = (
        <div className="vq-analytics-message">
            <Spinner label={tx("Loading chart")} />
        </div>
    );
    return (
        <section className="vq-analytics" aria-label={title}>
            <header className="vq-analytics-header">
                {description && <p>{description}</p>}
                <fieldset aria-label={periodLabel} className="vq-analytics-periods">
                    {collectionPeriods.map(([value, label]) => (
                        <button
                            key={value}
                            type="button"
                            aria-pressed={period === value}
                            onClick={() => onPeriodChange(value)}
                        >
                            {tx(label)}
                        </button>
                    ))}
                </fieldset>
            </header>
            <div className="vq-analytics-plot">
                {error ? (
                    <div className="vq-analytics-message">{error}</div>
                ) : loading ? (
                    pending
                ) : (
                    <Suspense fallback={pending}>
                        <AnalyticsPlot {...plot} />
                        {(empty || !plot.points.length) && (
                            <div className="vq-analytics-message" role="status">
                                {withoutFinalPeriod(emptyMessage)}
                            </div>
                        )}
                    </Suspense>
                )}
            </div>
            {footer}
        </section>
    );
}
