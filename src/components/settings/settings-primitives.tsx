import {
  Children,
  cloneElement,
  createContext,
  isValidElement,
  useContext,
  useId,
  useRef,
  type KeyboardEvent,
} from "react";
import { Monitor } from "lucide-react";
import { cn } from "@/lib/utils";
import { Input } from "@/components/ui/input";
import { Select, SelectTrigger } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { StatusSymbol, type StatusKind } from "@/components/ui/status-indicator";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";

const SectionHeadingLevel = createContext<"page" | "section">("page");

const SettingsPageTitle = createContext<string | null>(null);

export function SettingsPageTitleProvider({
  title,
  children,
}: {
  title: string | null;
  children: React.ReactNode;
}) {
  return <SettingsPageTitle.Provider value={title}>{children}</SettingsPageTitle.Provider>;
}

export function StackedSections({ children }: { children: React.ReactNode }) {
  return <SectionHeadingLevel.Provider value="section">{children}</SectionHeadingLevel.Provider>;
}

export function SectionHeader({
  title,
  description,
  action,
  icon,
  className,
}: {
  title: string;
  description?: React.ReactNode;
  action?: React.ReactNode;
  icon?: React.ReactNode;
  className?: string;
}) {
  const stacked = useContext(SectionHeadingLevel) === "section";
  const pageTitle = useContext(SettingsPageTitle);
  const titleInBar = !stacked && pageTitle !== null && pageTitle === title;
  if (titleInBar && !description && !action) return null;
  return (
    <div className={cn("@container", titleInBar ? "mb-6" : "mb-4", className)}>
      <div className="flex items-start justify-between gap-6 @max-[30rem]:flex-col @max-[30rem]:gap-3">
        <div className="min-w-0">
          {!titleInBar && (
            <div className="flex items-center gap-2">
              {icon}
              <h2 className="text-body leading-normal font-semibold text-foreground">{title}</h2>
            </div>
          )}
          {description && (
            <p
              className={cn(
                "max-w-prose text-pretty text-subtle-foreground",
                titleInBar ? "text-body-sm leading-normal" : "mt-0.5 text-label leading-relaxed",
              )}
            >
              {description}
            </p>
          )}
        </div>
        {action && <div className="flex shrink-0 items-center gap-2">{action}</div>}
      </div>
    </div>
  );
}

type ControlLabelProps = { id: string; "aria-describedby"?: string };

function labelControl(
  child: React.ReactNode,
  props: ControlLabelProps,
): { node: React.ReactNode; labelled: boolean } {
  if (
    !isValidElement<{ id?: string; children?: React.ReactNode }>(child) ||
    child.props.id
  ) {
    return { node: child, labelled: false };
  }
  if (child.type === Switch || child.type === Input) {
    return { node: cloneElement(child, props), labelled: true };
  }
  if (child.type === Select) {
    let labelled = false;
    const parts = Children.map(child.props.children, (part) => {
      if (labelled || !isValidElement<ControlLabelProps>(part) || part.type !== SelectTrigger) {
        return part;
      }
      labelled = true;
      return cloneElement(part, props);
    });
    return { node: cloneElement(child, undefined, parts), labelled };
  }
  return { node: child, labelled: false };
}

function DeviceOnlyMark({ id }: { id: string }) {
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-flex text-subtle-foreground">
            <Monitor className="size-3" aria-hidden />
            <span id={id} className="sr-only">
              Only on this device
            </span>
          </span>
        </TooltipTrigger>
        <TooltipContent>Only on this device. Not synced to your account.</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

export function DeviceOnlyLegend() {
  return (
    <span className="mt-1 flex items-center gap-1.5 text-label text-subtle-foreground">
      <Monitor className="size-3" aria-hidden />
      Only on this device. Everything else syncs to your account.
    </span>
  );
}

export function SettingRow({
  label,
  description,
  scope,
  children,
}: {
  label: string;
  description?: React.ReactNode;
  scope?: "device";
  children: React.ReactNode;
}) {
  const id = useId();
  const controlId = `${id}-control`;
  const labelId = `${id}-label`;
  const descriptionId = description ? `${id}-description` : undefined;
  const scopeId = scope ? `${id}-scope` : undefined;
  const describedBy = [descriptionId, scopeId].filter(Boolean).join(" ") || undefined;
  const control = labelControl(children, {
    id: controlId,
    "aria-describedby": describedBy,
  });
  const compact = isValidElement(children) && children.type === Switch;
  return (
    <div
      data-settings-row
      role={control.labelled ? undefined : "group"}
      aria-labelledby={control.labelled ? undefined : labelId}
      aria-describedby={control.labelled ? undefined : describedBy}
      className="@container -mx-2 rounded-sm px-2 py-2"
    >
      <div
        className={cn(
          "flex items-center justify-between gap-6",
          !compact && "@max-[30rem]:flex-col @max-[30rem]:items-start @max-[30rem]:gap-3",
        )}
      >
        <div className="min-w-0 space-y-0.5">
          <div className="flex items-center gap-1.5">
            <label
              id={labelId}
              htmlFor={control.labelled ? controlId : undefined}
              className="text-body-sm leading-normal font-medium text-foreground"
            >
              {label}
            </label>
            {scopeId && <DeviceOnlyMark id={scopeId} />}
          </div>
          {description && (
            <p id={descriptionId} className="max-w-lg text-label leading-relaxed text-pretty text-subtle-foreground">
              {description}
            </p>
          )}
        </div>
        <div className="max-w-full shrink-0">{control.node}</div>
      </div>
    </div>
  );
}

export function SubsectionHeader({
  title,
  description,
  action,
  className,
}: {
  title: string;
  description?: string;
  action?: React.ReactNode;
  className?: string;
}) {
  return (
    <div data-settings-row className={cn("@container mb-2", className)}>
      <div className="flex items-center justify-between gap-4 @max-[30rem]:flex-col @max-[30rem]:items-start @max-[30rem]:gap-3">
        <div className="min-w-0">
          <h3 className="text-caption leading-normal font-medium text-subtle-foreground">
            {title}
          </h3>
          {description && (
            <p className="mt-0.5 max-w-prose text-label leading-relaxed text-pretty text-subtle-foreground">
              {description}
            </p>
          )}
        </div>
        {action && <div className="max-w-full shrink-0">{action}</div>}
      </div>
    </div>
  );
}

export function SettingsCard({
  children,
  className,
  role,
}: {
  children: React.ReactNode;
  className?: string;
  role?: React.AriaRole;
}) {
  return (
    <div
      role={role}
      className={cn(
        "rounded-md bg-popover p-4",
        className,
      )}
    >
      {children}
    </div>
  );
}

export function SegmentedControl<T extends string>({
  value,
  onChange,
  options,
  ariaLabel,
  size = "md",
  disabled = false,
}: {
  value: T;
  onChange: (value: T) => void;
  options: { value: T; label: string; title?: string }[];
  ariaLabel?: string;
  disabled?: boolean;
  size?: "sm" | "md";
}) {
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const selectedIndex = options.findIndex((opt) => opt.value === value);
  const tabStop = selectedIndex === -1 ? 0 : selectedIndex;
  const moveSelection = (event: KeyboardEvent, index: number) => {
    const last = options.length - 1;
    let next: number;
    switch (event.key) {
      case "ArrowRight":
      case "ArrowDown":
        next = index === last ? 0 : index + 1;
        break;
      case "ArrowLeft":
      case "ArrowUp":
        next = index === 0 ? last : index - 1;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = last;
        break;
      default:
        return;
    }
    event.preventDefault();
    onChange(options[next].value);
    optionRefs.current[next]?.focus();
  };
  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      aria-disabled={disabled || undefined}
      className="inline-flex flex-wrap items-center gap-0.5"
    >
      {options.map((opt, index) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            ref={(node) => {
              optionRefs.current[index] = node;
            }}
            tabIndex={index === tabStop ? 0 : -1}
            onKeyDown={(event) => moveSelection(event, index)}
            type="button"
            role="radio"
            aria-checked={active}
            title={opt.title}
            disabled={disabled}
            onClick={() => onChange(opt.value)}
            className={cn(
              "inline-flex items-center rounded-control whitespace-nowrap transition-[color,background-color] duration-100",
              size === "sm" ? "h-6 px-2 text-label" : "h-6.5 px-2.5 text-body-sm",
              active
                ? "bg-sel font-semibold text-foreground"
                : "text-muted-foreground enabled:hover:bg-sel enabled:hover:text-foreground",
              disabled && "cursor-not-allowed text-subtle-foreground",
            )}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

export function SettingsNotice({
  status,
  role,
  className,
  children,
}: {
  status: StatusKind;
  role?: React.AriaRole;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div
      role={role}
      className={cn("flex items-start gap-2 text-body-sm leading-relaxed text-muted-foreground", className)}
    >
      <StatusSymbol status={status} labelled={false} className="mt-1" />
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}
