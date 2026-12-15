import { useParams, useNavigate } from 'react-router-dom';
import { useState, useEffect } from 'react';
import logger from '../utils/logger';
import { getStockDepth, getStockHistory, getStocksBySector } from '../services/api';
import { useStockDetail } from '../hooks/useStocks';
import LoadingSpinner from '../components/LoadingSpinner';
import Button from '../components/ui/Button';
import { MarketDepth, Floorsheet } from '../components/depth';
import MetricsPanel from '../components/MetricsPanel';
import StockChart from '../components/StockChart';
import { formatPrice, formatNumber, formatPercent, formatTurnover, formatTimestamp, getChangeClass, isBlankValue, toNumber } from '../utils/formatting';
import './StockDetailPage.css';

// ==================== Shared Helpers ====================

function getField(stock, nested1, nested2, ...keys) {
    for (const k of keys) {
        if (stock[k]) return stock[k];
        if (nested1?.[k]) return nested1[k];
        if (nested2?.[k]) return nested2[k];
    }
    return 0;
}

/** Fields that fall back to displayLtp when missing */
const OHLC_FIELDS = [
    ['open', 'open', 'openPrice'],
    ['high', 'high', 'highPrice'],
    ['low', 'low', 'lowPrice'],
];

/** Resolve a value with a chain of fallbacks */
const fallback = (...values) => values.find(v => v != null) ?? 0;

/** Resolve the last traded price from various API shapes */
function resolveLtp(stock, prices, trading) {
    return toNumber(getField(stock, prices, trading, 'ltp') || stock.close);
}

/** Resolve the previous close price from various API shapes */
function resolvePreviousClose(stock, prices, trading) {
    return toNumber(getField(stock, prices, trading, 'previousClose') || stock.close);
}

/** Display LTP falls back to previous close when LTP is zero */
function resolveDisplayLtp(ltp, previousClose) {
    return ltp > 0 ? ltp : previousClose;
}

/** Resolve common stock price fields from various API shapes */
function resolveStockPrices(stock) {
    const p = stock.prices || {};
    const t = stock.trading || {};

    const ltp = resolveLtp(stock, p, t);
    const pc = resolvePreviousClose(stock, p, t);
    const dLtp = resolveDisplayLtp(ltp, pc);

    const result = {
        ltp,
        previousClose: pc,
        displayLtp: dLtp,
        volume: toNumber(getField(stock, t, p, 'volume')),
        turnover: toNumber(getField(stock, t, p, 'turnover')),
        change: toNumber(fallback(stock.change, p.change)),
        changePercent: toNumber(fallback(stock.changePercent, p.changePercent)),
    };

    for (const [key, ...aliases] of OHLC_FIELDS) {
        result[key] = toNumber(getField(stock, p, t, ...aliases), dLtp) || dLtp;
    }

    return result;
}

/** Format a change value with direction symbol */
function formatChangeDisplay(change, changePercent) {
    const sym = change >= 0 ? '▲' : '▼';
    const sign = change >= 0 ? '+' : '';
    return `${sym} ${sign}${change.toFixed(2)} (${formatPercent(changePercent)})`;
}

/** Check if depth data needs to be loaded */
function needsDepthFetch(activeTab, depthData, symbol) {
    const isDepthTab = activeTab === 'depth' || activeTab === 'floorsheet';
    return isDepthTab && !depthData && !!symbol;
}

// ==================== Tab Config ====================

const TABS = [
    { key: 'overview', label: 'Overview' },
    { key: 'depth', label: 'Market Depth' },
    { key: 'floorsheet', label: 'Floorsheet' },
];

// ==================== Sub-Components ====================

/** Tab navigation bar */
function TabBar({ activeTab, onTabChange }) {
    return (
        <div className="sdp__tabs sdp-animate-fade-in sdp-stagger-2">
            {TABS.map(tab => (
                <button
                    key={tab.key}
                    className={`sdp__tab ${activeTab === tab.key ? 'active' : ''}`}
                    onClick={() => onTabChange(tab.key)}
                >
                    {tab.label}
                </button>
            ))}
        </div>
    );
}

/** Stock header card with price and change */
function StockHeader({ stock, p, navigate }) {
    return (
        <section className="sdp__header sdp-animate-fade-in sdp-stagger-1">
            <div className="sdp__header-left">
                <div className="sdp__symbol-row">
                    <h1 className="sdp__symbol">{stock.symbol}</h1>
                    <span className="sdp__sector">{stock.sector || 'Others'}</span>
                </div>
                <h2 className="sdp__company">{stock.companyName}</h2>
            </div>
            <div className="sdp__header-right">
                <span className="sdp__price">{formatPrice(p.displayLtp)}</span>
                <span className={`sdp__change ${getChangeClass(p.change)}`}>
                    {formatChangeDisplay(p.change, p.changePercent)}
                </span>
                <span className="sdp__updated">
                    Updated {formatTimestamp(stock.timestamp || stock.updatedAt)}
                </span>
            </div>
        </section>
    );
}

/** Key metrics grid (Open, High, Low, Prev Close, Volume, Turnover) */
const METRICS = [
    { label: 'Open', field: 'open', format: formatPrice },
    { label: 'High', field: 'high', format: formatPrice, cls: 'sdp__metric-value--up' },
    { label: 'Low', field: 'low', format: formatPrice, cls: 'sdp__metric-value--down' },
    { label: 'Prev Close', field: 'previousClose', format: formatPrice },
    { label: 'Volume', field: 'volume', format: formatNumber },
    { label: 'Turnover', field: 'turnover', format: formatTurnover },
];

function KeyMetrics({ p }) {
    return (
        <section className="sdp__metrics sdp-animate-fade-in sdp-stagger-3">
            <h3 className="sdp__section-title">Key Metrics</h3>
            <div className="sdp__metrics-grid">
                {METRICS.map(m => (
                    <div className="sdp__metric" key={m.label}>
                        <span className="sdp__metric-label">{m.label}</span>
                        <span className={`sdp__metric-value ${m.cls || ''}`}>{m.format(p[m.field])}</span>
                    </div>
                ))}
            </div>
        </section>
    );
}

/** Day range indicator */
function PriceSummary({ p }) {
    const rangePercent = p.high !== p.low ? ((p.displayLtp - p.low) / (p.high - p.low)) * 100 : 50;
    return (
        <section className="sdp__summary sdp-animate-fade-in sdp-stagger-4">
            <h3 className="sdp__section-title">Price Summary</h3>
            <div className="sdp__range-stack">
                <span className="sdp__range-label">Day Range</span>
                <div className="sdp__range-values">
                    <span className="sdp__range-min">{formatPrice(p.low)}</span>
                    <span className="sdp__range-max">{formatPrice(p.high)}</span>
                </div>
                <div className="sdp__range-track">
                    <div className="sdp__range-indicator" style={{ left: `${rangePercent}%` }}></div>
                </div>
                <div className="sdp__range-current">
                    Current: <strong>{formatPrice(p.displayLtp)}</strong>
                </div>
            </div>
        </section>
    );
}

/** Single related stock row */
function RelatedStockRow({ s, navigate }) {
    const change = toNumber(s.change);
    const changePercent = toNumber(s.changePercent);
    const ltp = toNumber(s.ltp || s.close);

    return (
        <div className="sdp__related-row" onClick={() => navigate(`/stock/${s.symbol}`)}>
            <span className="sdp__related-symbol">{s.symbol}</span>
            <span className="sdp__related-name">{s.companyName}</span>
            <span className="sdp__related-ltp">{formatPrice(ltp)}</span>
            <span className={`sdp__related-change ${getChangeClass(change)}`}>
                {formatChangeDisplay(change, changePercent)}
            </span>
        </div>
    );
}

/** Related stocks section */
function RelatedStocks({ relatedStocks, sector, navigate }) {
    if (relatedStocks.length === 0) return null;
    return (
        <section className="sdp__related sdp-animate-fade-in sdp-stagger-5">
            <h3 className="sdp__section-title">Related in {sector}</h3>
            <div className="sdp__related-table">
                {relatedStocks.map(s => (
                    <RelatedStockRow key={s.symbol} s={s} navigate={navigate} />
                ))}
            </div>
        </section>
    );
}

/** Renders the active tab's content */
function TabContent({ activeTab, p, relatedStocks, sector, navigate, symbol, depthData, depthLoading }) {
    if (activeTab === 'overview') {
        return (
            <>
                <KeyMetrics p={p} />
                <MetricsPanel symbol={symbol} />
                <PriceSummary p={p} />
                <RelatedStocks relatedStocks={relatedStocks} sector={sector} navigate={navigate} />
            </>
        );
    }
    if (activeTab === 'depth') {
        return (
            <div className="sdp-animate-fade-in">
                <MarketDepth symbol={symbol} data={depthData} loading={depthLoading} />
            </div>
        );
    }
    return (
        <div className="sdp-animate-fade-in">
            <Floorsheet symbol={symbol} data={depthData} loading={depthLoading} />
        </div>
    );
}

// ==================== Custom Hooks ====================

/** Lazily fetches depth data when a depth-related tab is active.
 *  Resets on symbol change and cancels the in-flight request. */
function useDepthData(activeTab, symbol) {
    const [data, setData] = useState(null);
    const [loading, setLoading] = useState(false);

    useEffect(() => {
        setData(null);
    }, [symbol]);

    useEffect(() => {
        if (!needsDepthFetch(activeTab, data, symbol)) return;
        const controller = new AbortController();
        let isActive = true;
        const fetchDepth = async () => {
            setLoading(true);
            try {
                setData(await getStockDepth(symbol, { signal: controller.signal }));
            } catch (err) {
                if (isActive) logger.error('Failed to fetch depth:', err);
            } finally {
                if (isActive) setLoading(false);
            }
        };
        fetchDepth();
        return () => {
            isActive = false;
            controller.abort();
        };
    }, [activeTab, symbol, data]);

    return { data, loading };
}

/** Fetches historical price data for charting; cancels on symbol change */
function useHistoryData(symbol) {
    const [data, setData] = useState([]);
    const [loading, setLoading] = useState(false);

    useEffect(() => {
        if (!symbol) return;
        const controller = new AbortController();
        let isActive = true;
        const fetchHistory = async () => {
            setLoading(true);
            try {
                const result = await getStockHistory(symbol, 180, { signal: controller.signal });
                if (isActive) setData(result || []);
            } catch (err) {
                if (isActive) logger.error('Failed to fetch history:', err);
            } finally {
                if (isActive) setLoading(false);
            }
        };
        fetchHistory();
        return () => {
            isActive = false;
            controller.abort();
        };
    }, [symbol]);

    return { data, loading };
}

/** Related stocks of the same sector; one fetch per sector, cancelled on change */
function useRelatedStocks(sector, symbol) {
    const [relatedStocks, setRelatedStocks] = useState([]);

    useEffect(() => {
        if (!sector) {
            setRelatedStocks([]);
            return;
        }
        const controller = new AbortController();
        let isActive = true;
        const fetchRelated = async () => {
            try {
                const result = await getStocksBySector(sector, { signal: controller.signal });
                if (!isActive) return;
                setRelatedStocks(
                    (result.stocks || [])
                        .filter(s => s.symbol !== symbol)
                        .slice(0, 5)
                );
            } catch (err) {
                if (isActive) logger.error('Failed to fetch related stocks:', err);
            }
        };
        fetchRelated();
        return () => {
            isActive = false;
            controller.abort();
        };
    }, [sector, symbol]);

    return relatedStocks;
}

// ==================== StockDetailPage ====================

function StockDetailPage() {
    const { symbol } = useParams();
    const navigate = useNavigate();
    const { stock, loading, error } = useStockDetail(symbol);
    const [activeTab, setActiveTab] = useState('overview');

    const { data: depthData, loading: depthLoading } = useDepthData(activeTab, symbol);
    const { data: historyData, loading: historyLoading } = useHistoryData(symbol);
    const relatedStocks = useRelatedStocks(stock?.sector, stock?.symbol);

    if (loading) {
        return <LoadingSpinner fullPage text="Loading stock details..." />;
    }

    if (error || !stock) {
        return (
            <div className="sdp">
                <div className="sdp__container">
                    <div className="sdp__error">
                        <h2>Stock Not Found</h2>
                        <p>Could not find stock with symbol: {symbol}</p>
                        <Button variant="primary" onClick={() => navigate('/')}>
                            Back to Home
                        </Button>
                    </div>
                </div>
            </div>
        );
    }

    const p = resolveStockPrices(stock);

    return (
        <div className="sdp">
            <div className="sdp__container">
                <button className="sdp__back" onClick={() => navigate('/')}>
                    ← Back to All Stocks
                </button>

                <StockHeader stock={stock} p={p} navigate={navigate} />
                
                <StockChart 
                    symbol={symbol} 
                    data={historyData} 
                    isLoading={historyLoading} 
                />

                <TabBar activeTab={activeTab} onTabChange={setActiveTab} />

                <div className="sdp__tab-content">
                    <TabContent
                        activeTab={activeTab}
                        p={p}
                        relatedStocks={relatedStocks}
                        sector={stock.sector}
                        navigate={navigate}
                        symbol={symbol}
                        depthData={depthData}
                        depthLoading={depthLoading}
                    />
                </div>
            </div>
        </div>
    );
}

export default StockDetailPage;
