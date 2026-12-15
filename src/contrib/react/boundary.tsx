import {
  Component,
  createElement,
  type ErrorInfo,
  type ReactNode,
} from "react";
import { AlertTriangle, RotateCw } from "lucide-react";
import { pluginIdOf, pluginLabel } from "../attribution";

interface ContribRenderProps<P> {
  render: (props: P) => ReactNode;
  props?: P;
}

export function ContribRender<P extends object>({ render, props }: ContribRenderProps<P>) {
  return createElement(render as (p: P) => ReactNode, props ?? ({} as P));
}

interface BoundaryProps {
  children: ReactNode;
  id: string;
  variant?: "chip" | "block" | "silent";
}

interface BoundaryState {
  error: Error | null;
}

export class ContribBoundary extends Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): BoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(`[plugins] ${this.props.id} failed to render`, error, info.componentStack);
  }

  componentDidUpdate(prev: BoundaryProps) {
    if (prev.id !== this.props.id && this.state.error) this.setState({ error: null });
  }

  private reset = () => this.setState({ error: null });

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    if (this.props.variant === "silent") return null;
    const name = pluginLabel(pluginIdOf(this.props.id));
    return (
      <span
        role="alert"
        title={`${this.props.id}: ${error.message}`}
        data-plugin-error={this.props.id}
        className={
          this.props.variant === "block"
            ? "flex items-center gap-2 px-3 py-2 text-caption text-bad"
            : "inline-flex items-center gap-1 rounded-md px-1.5 text-caption text-bad"
        }
      >
        <AlertTriangle className="size-3 shrink-0" aria-hidden />
        <span className="truncate">Plugin {name} failed</span>
        <button
          type="button"
          onClick={this.reset}
          className="inline-flex items-center gap-0.5 rounded-md px-1 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <RotateCw className="size-3" aria-hidden />
          Retry
        </button>
      </span>
    );
  }
}
