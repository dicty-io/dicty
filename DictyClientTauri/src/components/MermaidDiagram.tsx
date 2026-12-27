import React, { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Code, Copy, Download, Maximize2, Minus, Plus, Workflow, X } from "lucide-react";

const MIN_ZOOM = 0.2;
const MAX_ZOOM = 6;

interface Drawing {
  svg: string;
  width: number;
  height: number;
}

/// Loaded only when a document has a diagram, because the library is large.
async function draw(id: string, code: string): Promise<Drawing> {
  const { default: mermaid } = await import("mermaid");
  // The code comes from a text model, so labels must not run scripts or links.
  mermaid.initialize({ startOnLoad: false, theme: "neutral", securityLevel: "strict", suppressErrorRendering: true });
  const { svg } = await mermaid.render(id, code);
  const box = /viewBox="[-\d.e]+ [-\d.e]+ ([\d.]+) ([\d.]+)"/.exec(svg);
  return { svg, width: box ? Number(box[1]) : 800, height: box ? Number(box[2]) : 600 };
}

function saveSvg(svg: string) {
  const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "dicty-diagram.svg";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const HEADER_BUTTON = "flex items-center gap-1 text-white/50 hover:text-white transition-colors";
const TOOL_BUTTON =
  "p-1.5 rounded-lg text-white/70 hover:text-white hover:bg-white/10 transition-colors flex items-center gap-1.5 text-xs";

/// A Mermaid diagram inside a document. A click opens it large.
export const MermaidDiagram: React.FC<{ code: string }> = ({ code }) => {
  const id = `mermaid-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const [drawing, setDrawing] = useState<Drawing | null>(null);
  const [error, setError] = useState(false);
  const [showCode, setShowCode] = useState(false);
  const [isOpen, setIsOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let isCurrent = true;
    setError(false);
    draw(id, code).then(
      (result) => isCurrent && setDrawing(result),
      (err) => {
        console.warn("Mermaid diagram could not be drawn:", err);
        if (isCurrent) setError(true);
      }
    );
    return () => {
      isCurrent = false;
    };
  }, [id, code]);

  const copyCode = () => {
    navigator.clipboard.writeText(code);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    // Clicks here, also in the viewer, must not open or close the card around the document.
    <div
      className="my-2.5 rounded-xl border border-white/15 bg-black/30 overflow-hidden shadow-md"
      onClick={(event) => event.stopPropagation()}
    >
      <div className="px-3 py-1.5 bg-white/[0.05] border-b border-white/10 flex items-center gap-3 text-[11px]">
        <span className="flex-1 flex items-center gap-1.5 text-white/60 font-semibold">
          <Workflow className="w-3 h-3 text-[#87B996]" />
          Diagram
        </span>
        {drawing && !error && (
          <button type="button" onClick={() => setShowCode(!showCode)} aria-pressed={showCode} className={HEADER_BUTTON}>
            <Code className="w-3 h-3" />
            {showCode ? "Show diagram" : "Show code"}
          </button>
        )}
        <button type="button" onClick={copyCode} className={HEADER_BUTTON}>
          {copied ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
          {copied ? "Copied" : "Copy code"}
        </button>
      </div>
      {error && (
        <p className="px-3 pt-2 text-[11px] text-amber-300">This diagram has a mistake in its code and can&apos;t be drawn.</p>
      )}
      {error || showCode ? (
        <pre className="p-3 font-mono text-[11px] text-white/90 overflow-x-auto leading-relaxed select-text">
          <code>{code}</code>
        </pre>
      ) : drawing ? (
        <button
          type="button"
          onClick={() => setIsOpen(true)}
          aria-label="Open the diagram"
          className="block w-full p-4 bg-[#fff] cursor-zoom-in [&_svg]:mx-auto [&_svg]:max-h-[320px] [&_svg]:w-auto"
          dangerouslySetInnerHTML={{ __html: drawing.svg }}
        />
      ) : (
        <p className="p-3 text-[11px] text-white/50">Drawing the diagram…</p>
      )}
      {isOpen && drawing && <DiagramViewer drawing={drawing} onClose={() => setIsOpen(false)} />}
    </div>
  );
};

/// The diagram on the whole window: scroll to zoom, drag to move.
const DiagramViewer: React.FC<{ drawing: Drawing; onClose: () => void }> = ({ drawing, onClose }) => {
  const canvasRef = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ zoom: 1, x: 0, y: 0 });
  const dragRef = useRef<{ x: number; y: number } | null>(null);

  const fit = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const { clientWidth, clientHeight } = canvas;
    const zoom = Math.min((clientWidth - 48) / drawing.width, (clientHeight - 48) / drawing.height, 2);
    setView({ zoom, x: (clientWidth - drawing.width * zoom) / 2, y: (clientHeight - drawing.height * zoom) / 2 });
  };

  /// Keeps the point under the mouse, or the middle, where it is.
  const zoomBy = (factor: number, at?: { x: number; y: number }) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const point = at || { x: canvas.clientWidth / 2, y: canvas.clientHeight / 2 };
    setView((old) => {
      const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, old.zoom * factor));
      const ratio = zoom / old.zoom;
      return { zoom, x: point.x - (point.x - old.x) * ratio, y: point.y - (point.y - old.y) * ratio };
    });
  };

  useEffect(() => {
    fit();
    const canvas = canvasRef.current;
    // React's wheel handler is passive, and the page behind must not scroll.
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const box = canvas!.getBoundingClientRect();
      zoomBy(Math.exp(-event.deltaY * 0.0015), { x: event.clientX - box.left, y: event.clientY - box.top });
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
      else if (event.key === "+" || event.key === "=") zoomBy(1.25);
      else if (event.key === "-") zoomBy(0.8);
      else if (event.key === "0") fit();
    };
    canvas?.addEventListener("wheel", onWheel, { passive: false });
    window.addEventListener("keydown", onKey);
    return () => {
      canvas?.removeEventListener("wheel", onWheel);
      window.removeEventListener("keydown", onKey);
    };
  }, []);

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Diagram"
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-md p-6 flex"
      onClick={(event) => event.target === event.currentTarget && onClose()}
    >
      <div className="flex-1 min-w-0 flex flex-col rounded-2xl border border-white/15 bg-[#1a1d22] overflow-hidden shadow-2xl">
        <div className="flex items-center gap-1 px-3 py-2 border-b border-white/10">
          <span className="flex-1 text-sm font-semibold text-white">Diagram</span>
          <button type="button" onClick={() => zoomBy(0.8)} aria-label="Zoom out" className={TOOL_BUTTON}>
            <Minus className="w-4 h-4" />
          </button>
          <span className="w-12 text-center text-xs text-white/70 tabular-nums">{Math.round(view.zoom * 100)}%</span>
          <button type="button" onClick={() => zoomBy(1.25)} aria-label="Zoom in" className={TOOL_BUTTON}>
            <Plus className="w-4 h-4" />
          </button>
          <button type="button" onClick={fit} className={TOOL_BUTTON}>
            <Maximize2 className="w-3.5 h-3.5" />
            Fit
          </button>
          <button type="button" onClick={() => saveSvg(drawing.svg)} className={TOOL_BUTTON}>
            <Download className="w-3.5 h-3.5" />
            Save as SVG
          </button>
          <button type="button" autoFocus onClick={onClose} aria-label="Close" className={TOOL_BUTTON}>
            <X className="w-4 h-4" />
          </button>
        </div>
        <div
          ref={canvasRef}
          className="relative flex-1 min-h-0 overflow-hidden bg-[#fff] cursor-grab active:cursor-grabbing touch-none select-none"
          onPointerDown={(event) => {
            event.currentTarget.setPointerCapture(event.pointerId);
            dragRef.current = { x: event.clientX - view.x, y: event.clientY - view.y };
          }}
          onPointerMove={(event) => {
            const start = dragRef.current;
            if (start) setView((old) => ({ ...old, x: event.clientX - start.x, y: event.clientY - start.y }));
          }}
          onPointerUp={() => (dragRef.current = null)}
          onPointerCancel={() => (dragRef.current = null)}
        >
          {/* Sized rather than scaled, so that text stays sharp. */}
          <div
            className="absolute [&_svg]:!max-w-none [&_svg]:w-full [&_svg]:h-full"
            style={{ left: view.x, top: view.y, width: drawing.width * view.zoom, height: drawing.height * view.zoom }}
            dangerouslySetInnerHTML={{ __html: drawing.svg }}
          />
        </div>
      </div>
    </div>,
    document.body
  );
};
