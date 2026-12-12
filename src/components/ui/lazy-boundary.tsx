import {
  Component,
  Suspense,
  useLayoutEffect,
  useState,
  type ComponentType,
  type ErrorInfo,
  type ReactNode,
} from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

interface LazyBoundaryProps {
  children: ReactNode;
  /** Human-readable surface name used by both loading and error states. */
  label: string;
  className?: string;
  /** Overlay chunks retain the visible shell and load inside a compact card. */
  presentation?: "surface" | "overlay";
  /**
   * For an overlay kept mounted while closed: its loading and error states
   * show only while open, and closing clears a failure so the next open
   * retries. Without this, a dialog that threw would leave its full-screen
   * error over the app after Escape.
   */
  open?: boolean;
}

interface ChunkErrorBoundaryProps extends LazyBoundaryProps {}

interface ChunkErrorBoundaryState {
  error: Error | null;
}

/** A rejected dynamic import is a render error, not a Suspense state. Keep the
 * shell usable and give the user a deterministic recovery path. */
class ChunkErrorBoundary extends Component<
  ChunkErrorBoundaryProps,
  ChunkErrorBoundaryState
> {
  state: ChunkErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ChunkErrorBoundaryState {
    return { error };
  }

  componentDidUpdate(prevProps: ChunkErrorBoundaryProps) {
    if (this.state.error && prevProps.open && this.props.open === false) {
      this.setState({ error: null });
    }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(`[lazy-boundary] Failed to load ${this.props.label}`, error, info);
  }

  render() {
    if (!this.state.error) return this.props.children;
    if (this.props.open === false) return null;
    const overlay = this.props.presentation === "overlay";
    return (
      <div
        role="alert"
        className={cn(
          "flex min-h-20 w-full items-center justify-center px-4 text-center text-body text-muted-foreground",
          overlay ? "bg-background/20 backdrop-blur-[1px]" : "bg-background",
          this.props.className,
        )}
      >
        <div
          className={cn(
            "flex flex-col items-center justify-center gap-2",
            overlay &&
              "rounded-lg border border-border/70 bg-popover/95 px-4 py-3 shadow-xl",
          )}
        >
          <span>Couldn’t load {this.props.label}.</span>
          <Button size="sm" variant="outline" onClick={() => window.location.reload()}>
            Reload Codemux
          </Button>
        </div>
      </div>
    );
  }
}

function Loading({
  label,
  className,
  presentation = "surface",
}: Omit<LazyBoundaryProps, "children" | "open">) {
  const overlay = presentation === "overlay";
  return (
    <div
      role="status"
      aria-label={`Loading ${label}`}
      className={cn(
        "flex min-h-20 w-full items-center justify-center px-4 text-body text-muted-foreground",
        overlay ? "bg-background/20 backdrop-blur-[1px]" : "bg-background",
        className,
      )}
    >
      <span
        className={cn(
          "flex items-center gap-2",
          overlay &&
            "rounded-lg border border-border/70 bg-popover/95 px-3 py-2 shadow-xl",
        )}
      >
        {overlay && (
          <span
            aria-hidden
            className="size-1.5 rounded-full bg-primary motion-safe:animate-pulse"
          />
        )}
        Loading {label}…
      </span>
    </div>
  );
}

/** Shared loading/error contract for route, overlay, and pane chunks. */
export function LazyBoundary({
  children,
  label,
  className,
  presentation,
  open,
}: LazyBoundaryProps) {
  return (
    <ChunkErrorBoundary
      key={label}
      label={label}
      className={className}
      presentation={presentation}
      open={open}
    >
      <Suspense fallback={open === false ? null : (
        <Loading label={label} className={className} presentation={presentation} />
      )}>
        {children}
      </Suspense>
    </ChunkErrorBoundary>
  );
}

/** Suspense can hold a resolved chunk behind its fallback for ~300 ms.
 * The first pane owns keyboard input. Share the import across mounts and
 * allow the owner to commit as soon as its code is available. */
export function createPaneLoader<T>(load: () => Promise<T>) {
  type Result = { value: T } | { error: unknown };
  let ready: Result | undefined;
  let request: Promise<Result> | undefined;

  return function usePaneModule(enabled = true) {
    const [result, setResult] = useState(ready);
    useLayoutEffect(() => {
      if (!enabled || result) return;
      let active = true;
      request ??= load().then(
        (value) => (ready = { value }),
        (error: unknown) => (ready = { error }),
      );
      void request.then((loaded) => {
        if (active) setResult(loaded);
      });
      return () => {
        active = false;
      };
    }, [enabled, result]);
    if (result && "error" in result) throw result.error;
    return result?.value;
  };
}

export function lazyPane<P extends object>(
  label: string,
  load: () => Promise<ComponentType<P>>,
) {
  const usePane = createPaneLoader(load);

  function Content(props: P) {
    const Pane = usePane();
    return Pane ? <Pane {...props} /> : <Loading label={label} className="h-full" />;
  }

  return function LazyPane(props: P) {
    return (
      <LazyBoundary label={label} className="h-full">
        <Content {...props} />
      </LazyBoundary>
    );
  };
}
