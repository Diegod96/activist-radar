import cytoscape, { type Core, type ElementDefinition, type StylesheetJson } from 'cytoscape';
import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import type { Form13fManagerSummary, Form13fOverlapEdgeSummary } from '../shared/contracts.ts';
import { formatPercent, shortManagerName } from './format.ts';

export interface OverlapGraphProps {
  /** The exact edges shown in the ranked overlap table. */
  edges: Form13fOverlapEdgeSummary[];
  /** The manager cohort for the same quarter, used for node labels and metadata. */
  managers: Form13fManagerSummary[];
  selectedEdgeId: string | undefined;
  selectedManagerCik: string | undefined;
  onSelectEdge: (edgeId: string) => void;
  onSelectManager: (managerCik: string) => void;
}

export interface OverlapGraphNode {
  id: string;
  label: string;
  name: string;
  verified: boolean;
  positionCountN: number | null;
  reportedNonOptionShareValue: number | null;
}

export interface OverlapGraphEdge {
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
  edges: readonly Form13fOverlapEdgeSummary[],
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
      label: `${edge.overlapPct.toFixed(1)}%`,
      weight: edge.overlapPct,
      pairLabel: `${shortManagerName(edge.managerAName)} ↔ ${shortManagerName(edge.managerBName)}`,
    }),
  );
  return { nodes, links };
}

// Concrete colors mirror the editorial tokens in styles.css (canvas styles cannot read CSS variables).
const INK = '#11283c';
const INK_3 = '#536679';
const ACCENT = '#08685e';
const HAIRLINE = '#b9c7d3';
const PAPER = '#ffffff';
const VERIFIED = '#116546';

const STYLE: StylesheetJson = [
  {
    selector: 'node',
    style: {
      'background-color': PAPER,
      'border-width': 2,
      'border-color': VERIFIED,
      label: 'data(label)',
      color: INK,
      'font-size': 11,
      'font-weight': 600,
      'text-valign': 'bottom',
      'text-margin-y': 6,
      width: 22,
      height: 22,
    },
  },
  {
    selector: 'edge',
    style: {
      // Width grows monotonically with the stored overlap % (0–100).
      width: 'mapData(weight, 0, 100, 1.5, 12)',
      'line-color': HAIRLINE,
      'curve-style': 'bezier',
      label: 'data(label)',
      'font-size': 10,
      color: INK_3,
      'text-background-color': PAPER,
      'text-background-opacity': 1,
      'text-background-padding': '2px',
    },
  },
  { selector: 'edge.is-selected', style: { 'line-color': ACCENT, color: ACCENT, 'z-index': 10 } },
  { selector: 'node.is-selected', style: { 'background-color': ACCENT, 'border-color': ACCENT } },
  { selector: 'edge.is-related', style: { 'line-color': '#8aa4c4' } },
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

  const handlers = useRef({ onSelectEdge, onSelectManager });
  handlers.current = { onSelectEdge, onSelectManager };

  const elementsKey = `${nodes.map((node) => node.id).join(',')}|${links.map((link) => `${link.id}=${link.weight}`).join(',')}`;

  useEffect(() => {
    const container = containerRef.current;
    if (!container || !canvasAvailable()) {
      setCanvasReady(false);
      return;
    }
    const elements: ElementDefinition[] = [
      ...nodes.map((node) => ({ group: 'nodes' as const, data: { ...node } })),
      ...links.map((link) => ({ group: 'edges' as const, data: { ...link } })),
    ];
    let cy: Core;
    try {
      cy = cytoscape({
        container,
        elements,
        style: STYLE,
        layout: { name: 'circle', animate: false, fit: true, padding: 36, sort: (a, b) => (a.id() < b.id() ? -1 : 1) },
        userZoomingEnabled: false,
        boxSelectionEnabled: false,
        autoungrabify: true,
      });
    } catch {
      setCanvasReady(false);
      return;
    }
    cy.on('tap', 'edge', (event) => handlers.current.onSelectEdge(event.target.id()));
    cy.on('tap', 'node', (event) => handlers.current.onSelectManager(event.target.id()));
    cyRef.current = cy;
    setCanvasReady(true);
    return () => {
      cyRef.current = null;
      cy.destroy();
    };
    // elementsKey captures every input that changes the graph.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [elementsKey]);

  useEffect(() => {
    const cy = cyRef.current;
    if (!cy) return;
    cy.elements().removeClass('is-selected is-related');
    if (selectedEdgeId) cy.getElementById(selectedEdgeId).addClass('is-selected');
    if (selectedManagerCik) {
      const node = cy.getElementById(selectedManagerCik);
      node.addClass('is-selected');
      node.connectedEdges().addClass('is-related');
    }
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
      <div
        ref={containerRef}
        className={`overlap-graph__canvas${canvasReady === false ? ' overlap-graph__canvas--hidden' : ''}`}
        role="img"
        aria-label={`Overlap graph: ${links.length} manager ${links.length === 1 ? 'pair' : 'pairs'} across ${nodes.length} managers. Use the lists alongside to select a pair or manager.`}
      />
      {canvasReady === false && (
        <p className="overlap-graph__fallback subtle" data-testid="overlap-graph-fallback">
          The drawing is unavailable in this browser. Every pair and manager is listed here instead.
        </p>
      )}
      <div className="overlap-graph__legend">
        <div className="overlap-graph__group">
          <h3>Pairs ({links.length})</h3>
          <ul>
            {links.map((link) => (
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
                  <span className="tabular">{formatPercent(link.weight)}</span>
                </button>
              </li>
            ))}
          </ul>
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
                    {node.positionCountN === null ? 'Withheld' : `N=${node.positionCountN}`}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </div>
  );
}
