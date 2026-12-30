import cytoscape, { type Core, type ElementDefinition, type StylesheetJson } from 'cytoscape';
import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { flushSync } from 'react-dom';
import type { Form13fManagerSummary } from '../shared/contracts.ts';
import type { OverlapRow } from './api/client.ts';
import { formatCount, formatWeight, shortManagerName, plural } from './format.ts';

/** Buttons listed before the rest is asked for. */
const FIRST_PAIRS = 100;

interface OverlapGraphProps {
  /** Every edge the ranked overlap table can show. */
  edges: OverlapRow[];
  /** The manager cohort for the same quarter, used for node labels and metadata. */
  managers: Form13fManagerSummary[];
  selectedEdgeId: string | undefined;
  selectedManagerCik: string | undefined;
  onSelectEdge: (edgeId: string) => void;
  onSelectManager: (managerCik: string) => void;
}

interface OverlapGraphNode {
  id: string;
  label: string;
  name: string;
  verified: boolean;
  positionCountN: number | null;
  reportedNonOptionShareValue: number | null;
}

interface OverlapGraphEdge {
  id: string;
  source: string;
  target: string;
  label: string;
  weight: number;
  pairLabel: string;
}

/**
 * Deterministic graph model: one node per manager that appears in an edge (sorted by CIK) and exactly
 * one graph edge per table edge, in table order. Nothing is recomputed: weights are the stored overlap %.
 */
export function buildOverlapElements(
  edges: readonly Omit<OverlapRow, 'topHoldings'>[],
  managers: readonly Form13fManagerSummary[],
): { nodes: OverlapGraphNode[]; links: OverlapGraphEdge[] } {
  const byCik = new Map(managers.map((manager) => [manager.managerCik, manager]));
  const fromEdges = new Map<
    string,
    { name: string; positionCountN: number; reportedNonOptionShareValue: number }
  >();
  for (const edge of edges) {
    fromEdges.set(edge.managerACik, {
      name: edge.managerAName,
      positionCountN: edge.managerAPositionCountN,
      reportedNonOptionShareValue: edge.managerADenominatorUsd,
    });
    fromEdges.set(edge.managerBCik, {
      name: edge.managerBName,
      positionCountN: edge.managerBPositionCountN,
      reportedNonOptionShareValue: edge.managerBDenominatorUsd,
    });
  }
  const nodes = [...fromEdges.keys()].sort().map((cik): OverlapGraphNode => {
    const summary = byCik.get(cik);
    const fallback = fromEdges.get(cik)!;
    const name = summary?.managerName ?? fallback.name;
    return {
      id: cik,
      label: shortManagerName(name),
      name,
      verified: summary ? summary.status === 'verified' : true,
      positionCountN: summary?.positionCountN ?? fallback.positionCountN,
      reportedNonOptionShareValue: summary?.reportedNonOptionShareValue ?? fallback.reportedNonOptionShareValue,
    };
  });
  const links = edges.map(
    (edge): OverlapGraphEdge => ({
      id: edge.edgeId,
      source: edge.managerACik,
      target: edge.managerBCik,
      label: formatWeight(edge.overlapPct),
      weight: edge.overlapPct,
      pairLabel: `${shortManagerName(edge.managerAName)} ↔ ${shortManagerName(edge.managerBName)}`,
    }),
  );
  return { nodes, links };
}

// Concrete colors mirror the tokens in styles.css (canvas styles cannot read CSS variables).
const INK = '#141416';
const INK_3 = '#5f5f68';
const ACCENT = '#0f766e';
const ACCENT_LIGHT = '#bcdcd6';
const PAPER = '#ffffff';
const WITHHELD = '#b45309';
const FONT = 'ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
const FIT_PADDING = 44;

const NODE_MIN = 18;
const NODE_MAX = 38;

/**
 * Display-only node diameter. Scales the stored position count N linearly across the
 * smallest and largest N on screen, so the biggest book reads clearly bigger at any scale.
 */
function nodeSizer(counts: ReadonlyArray<number | null>): (positionCountN: number | null) => number {
  const known = counts.filter((n): n is number => n !== null);
  const min = known.length ? Math.min(...known) : 0;
  const max = known.length ? Math.max(...known) : 0;
  return (n) => {
    if (n === null) return NODE_MIN + 4;
    if (max === min) return (NODE_MIN + NODE_MAX) / 2;
    return NODE_MIN + ((n - min) / (max - min)) * (NODE_MAX - NODE_MIN);
  };
}

const STYLE: StylesheetJson = [
  {
    selector: 'node',
    style: {
      'background-color': PAPER,
      'border-width': 2,
      'border-color': ACCENT,
      label: 'data(label)',
      color: INK,
      'font-family': FONT,
      'font-size': 12,
      'font-weight': 600,
      'text-valign': 'bottom',
      'text-margin-y': 7,
      'text-background-color': PAPER,
      'text-background-opacity': 0.85,
      'text-background-padding': '2px',
      'text-background-shape': 'roundrectangle',
      width: 'data(size)',
      height: 'data(size)',
    },
  },
  { selector: 'node[?withheld]', style: { 'border-color': WITHHELD, 'border-style': 'dashed' } },
  {
    selector: 'edge',
    style: {
      // Width and color both grow monotonically with the stored overlap % (0–100).
      width: 'mapData(weight, 0, 100, 2, 11)',
      'line-color': `mapData(weight, 0, 100, ${ACCENT_LIGHT}, ${ACCENT})`,
      'line-cap': 'round',
      'curve-style': 'bezier',
      label: 'data(label)',
      'font-family': FONT,
      'font-size': 12,
      'font-weight': 600,
      color: INK_3,
      'text-background-color': PAPER,
      'text-background-opacity': 1,
      'text-background-padding': '3px',
      'text-background-shape': 'roundrectangle',
      'text-border-width': 0.5,
      'text-border-color': '#dcdcdf',
      'text-border-opacity': 1,
    },
  },
  {
    selector: 'edge.is-selected',
    style: {
      'line-color': ACCENT,
      color: ACCENT,
      'z-index': 10,
      'underlay-color': ACCENT,
      'underlay-opacity': 0.14,
      'underlay-padding': 6,
    },
  },
  {
    selector: 'node.is-selected',
    style: { 'background-color': ACCENT, 'border-color': ACCENT, 'underlay-color': ACCENT, 'underlay-opacity': 0.14, 'underlay-padding': 6 },
  },
  { selector: 'edge.is-related', style: { color: ACCENT } },
  { selector: 'edge.is-dimmed', style: { 'line-opacity': 0.68 } },
];

/** jsdom and some headless browsers have no 2D canvas; skip the renderer there and keep the accessible list. */
function canvasAvailable(): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') return false;
  if (/jsdom/i.test(window.navigator.userAgent)) return false;
  try {
    return document.createElement('canvas').getContext('2d') !== null;
  } catch {
    return false;
  }
}

export default function OverlapGraph({
  edges,
  managers,
  selectedEdgeId,
  selectedManagerCik,
  onSelectEdge,
  onSelectManager,
}: OverlapGraphProps): ReactElement {
  const { nodes, links } = useMemo(() => buildOverlapElements(edges, managers), [edges, managers]);
  const containerRef = useRef<HTMLDivElement>(null);
  const cyRef = useRef<Core | null>(null);
  const [canvasReady, setCanvasReady] = useState<boolean | null>(null);
  const pairsRef = useRef<HTMLUListElement>(null);
  const [allPairs, setAllPairs] = useState(false);

  const handlers = useRef({ onSelectEdge, onSelectManager });
  handlers.current = { onSelectEdge, onSelectManager };

  const elementsKey = useMemo(() => JSON.stringify([nodes, links]), [nodes, links]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || !canvasAvailable()) {
      setCanvasReady(false);
      return;
    }
    const nodeSize = nodeSizer(nodes.map((node) => node.positionCountN));
    const elements: ElementDefinition[] = [
      ...nodes.map((node) => ({
        group: 'nodes' as const,
        data: { ...node, size: nodeSize(node.positionCountN), withheld: !node.verified },
      })),
      ...links.map((link) => ({ group: 'edges' as const, data: { ...link } })),
    ];
    let cy: Core;
    try {
      cy = cytoscape({
        container,
        elements,
        style: STYLE,
        layout: { name: 'circle', animate: false, fit: true, padding: FIT_PADDING, sort: (a, b) => (a.id() < b.id() ? -1 : 1) },
        userZoomingEnabled: false,
        boxSelectionEnabled: false,
        autoungrabify: true,
      });
    } catch {
      setCanvasReady(false);
      return;
    }
    // Give the dialog a real, stationary opener even when the tap lands on a canvas pixel.
    cy.on('tap', 'node, edge', (event) => {
      container.focus({ preventScroll: true });
      const select = event.target.isNode() ? handlers.current.onSelectManager : handlers.current.onSelectEdge;
      select(event.target.id());
    });
    cy.on('mouseover', 'node, edge', () => { container.style.cursor = 'pointer'; });
    cy.on('mouseout', 'node, edge', () => { container.style.cursor = ''; });
    // The panel can change width after mount (grid reflow, scrollbars). Refit so nothing is clipped.
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => {
      cy.resize();
      cy.fit(undefined, FIT_PADDING);
    });
    observer?.observe(container);
    cyRef.current = cy;
    setCanvasReady(true);
    return () => {
      observer?.disconnect();
      cyRef.current = null;
      cy.destroy();
    };
    // elementsKey captures every input that changes the graph.
  }, [elementsKey]);

  useEffect(() => {
    const cy = cyRef.current;
    if (!cy) return;
    cy.elements().removeClass('is-selected is-related is-dimmed');
    let focus = cy.collection();
    if (selectedEdgeId) {
      const edge = cy.getElementById(selectedEdgeId).addClass('is-selected');
      focus = focus.union(edge).union(edge.connectedNodes());
    }
    if (selectedManagerCik) {
      const node = cy.getElementById(selectedManagerCik);
      node.addClass('is-selected');
      const related = node.connectedEdges().addClass('is-related');
      focus = focus.union(node).union(related).union(related.connectedNodes());
    }
    if (focus.nonempty()) cy.elements().difference(focus).addClass('is-dimmed');
  }, [selectedEdgeId, selectedManagerCik, canvasReady, elementsKey]);

  return (
    <div
      className="overlap-graph"
      data-testid="overlap-graph"
      data-edge-count={links.length}
      data-node-count={nodes.length}
      data-edge-ids={links.map((link) => link.id).join(',')}
      data-renderer={canvasReady ? 'canvas' : 'list'}
    >
      <div className="overlap-graph__stage">
        <div
          ref={containerRef}
          className={`overlap-graph__canvas${canvasReady === false ? ' overlap-graph__canvas--hidden' : ''}`}
          tabIndex={-1}
          role="img"
          aria-label={`Overlap graph: ${links.length} manager ${links.length === 1 ? 'pair' : 'pairs'} across ${nodes.length} managers. Open Pair and manager audits below to select a pair or manager.`}
        />
        {canvasReady && (
          <p className="overlap-graph__key subtle" aria-hidden="true">
            <span className="overlap-graph__key-item">
              <span className="overlap-graph__key-line" /> Thicker, darker line: higher overlap
            </span>
            <span className="overlap-graph__key-item">
              <span className="overlap-graph__key-node" /> Larger circle: more positions
            </span>
          </p>
        )}
      </div>
      {canvasReady === false && (
        <p className="overlap-graph__fallback subtle" data-testid="overlap-graph-fallback">
          The drawing is unavailable in this browser. Every pair and manager is listed here instead.
        </p>
      )}
      <details className="graph-audits" open={canvasReady === false}>
        <summary>Pair and manager audits</summary>
        <div className="overlap-graph__legend">
          <div className="overlap-graph__group">
            <h3>Pairs ({links.length})</h3>
            <ul ref={pairsRef}>
              {(allPairs ? links : links.slice(0, FIRST_PAIRS)).map((link) => (
                <li key={link.id}>
                  <button
                    type="button"
                    className="overlap-graph__item"
                    aria-pressed={link.id === selectedEdgeId}
                    data-testid="graph-edge-button"
                    data-edge-id={link.id}
                    onClick={() => onSelectEdge(link.id)}
                  >
                    <span>{link.pairLabel}</span>
                    <span className="tabular">{link.label}</span>
                  </button>
                </li>
              ))}
            </ul>
            {!allPairs && links.length > FIRST_PAIRS && (
              <button type="button" className="link-button" onClick={() => {
                // The button goes away, so move focus to the first new pair.
                flushSync(() => setAllPairs(true));
                pairsRef.current?.querySelectorAll('button')[FIRST_PAIRS]?.focus({ preventScroll: true });
              }}>
                Show all {formatCount(links.length)} pairs
              </button>
            )}
          </div>
          <div className="overlap-graph__group">
            <h3>Managers ({nodes.length})</h3>
            <ul>
              {nodes.map((node) => (
                <li key={node.id}>
                  <button
                    type="button"
                    className="overlap-graph__item"
                    aria-pressed={node.id === selectedManagerCik}
                    data-testid="graph-node-button"
                    data-manager-cik={node.id}
                    title={node.name}
                    onClick={() => onSelectManager(node.id)}
                  >
                    <span>{node.label}</span>
                    <span className="subtle tabular">
                      {node.positionCountN === null ? 'Withheld' : plural(node.positionCountN, 'position', 'positions')}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        </div>
      </details>
    </div>
  );
}
