import { useState } from "react";
import { ArrowUp, ArrowDown, Plus, X, RotateCcw, Check } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  FOOTER_ACTIONS,
  FOOTER_ICONS,
  getFooterAction,
  isFooterActionAvailable,
  type FooterIconId,
} from "@/lib/footer-actions";
import { useFooterPinsStore, type FooterPin } from "@/stores/footer-pins-store";
import { useFooterAvailability } from "./footer-availability";
import { Eyebrow, eyebrowVariants } from "@/components/ui/eyebrow";
import { cn } from "@/lib/utils";

function IconPicker({ pin }: { pin: FooterPin }) {
  const [open, setOpen] = useState(false);
  const setIcon = useFooterPinsStore((s) => s.setIcon);
  const action = getFooterAction(pin.id)!;
  const Icon = pin.iconId ? FOOTER_ICONS[pin.iconId] : action.icon;
  const choose = (id?: FooterIconId) => {
    setIcon(pin.id, id);
    setOpen(false);
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          size="icon-sm"
          aria-label={`Choose icon for ${action.label}`}
          title="Choose icon"
        >
          <Icon className="size-3.5" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-64 p-1.5" align="start">
        <Eyebrow className="px-2 pt-1 pb-1.5">Choose a bundled icon</Eyebrow>
        <Button
          variant="ghost"
          size="sm"
          className="mb-1 w-full justify-start"
          onClick={() => choose()}
        >
          <action.icon className="size-3.5" /> Default icon{" "}
          {!pin.iconId && <Check className="ml-auto size-3.5" />}
        </Button>
        <div className="grid grid-cols-6 gap-0.5">
          {Object.entries(FOOTER_ICONS).map(([id, Glyph]) => (
            <Button
              key={id}
              variant="ghost"
              size="icon-sm"
              aria-label={`${id} icon`}
              aria-pressed={pin.iconId === id}
              title={id}
              onClick={() => choose(id as FooterIconId)}
              className="aria-pressed:bg-sel aria-pressed:text-foreground"
            >
              <Glyph className="size-3.5" />
            </Button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function CustomizeFooterDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { pins, togglePin, movePin, reset } = useFooterPinsStore();
  const { agentChatEnabled, hasDevices } = useFooterAvailability();
  const [search, setSearch] = useState("");
  const available = FOOTER_ACTIONS.filter(
    (action) =>
      isFooterActionAvailable(action, agentChatEnabled, hasDevices) &&
      !pins.some((pin) => pin.id === action.id) &&
      action.label.toLowerCase().includes(search.toLowerCase()),
  );
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[85vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-lg">
        <DialogHeader className="px-6 pt-5 pb-3">
          <DialogTitle>Customize footer</DialogTitle>
          <DialogDescription>
            Keep your frequent destinations close. Changes save on this device.
          </DialogDescription>
        </DialogHeader>
        <div className="thin-scrollbar [scrollbar-gutter:stable] min-h-0 overflow-y-auto px-6 py-2">
          <h3 className={cn(eyebrowVariants(), "mb-1.5 flex gap-1.5")}>
            Pinned destinations
            <span className="tabular-nums">{pins.length}</span>
          </h3>
          {pins.length === 0 && (
            <p className="py-3 text-body-sm text-muted-foreground">
              No pins yet. Your app menu stays in the footer.
            </p>
          )}
          <ol className="-mx-2 flex flex-col">
            {pins.map((pin, index) => {
              const action = getFooterAction(pin.id)!;
              const available = isFooterActionAvailable(
                action,
                agentChatEnabled,
                hasDevices,
              );
              return (
                <li
                  key={pin.id}
                  className="group/pin flex min-h-10 items-center gap-2.5 rounded-control px-2 py-1 transition-colors duration-150 hover:bg-sel"
                >
                  <IconPicker pin={pin} />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-body-sm font-medium">
                      {action.label}
                    </p>
                    {!available && (
                      <p className="text-label text-subtle-foreground">
                        Hidden until available
                      </p>
                    )}
                  </div>
                  <div className="flex shrink-0">
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={`Move ${action.label} up`}
                      disabled={index === 0}
                      onClick={() => movePin(pin.id, -1)}
                    >
                      <ArrowUp className="size-3.5" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={`Move ${action.label} down`}
                      disabled={index === pins.length - 1}
                      onClick={() => movePin(pin.id, 1)}
                    >
                      <ArrowDown className="size-3.5" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={`Remove ${action.label}`}
                      onClick={() => togglePin(pin.id)}
                    >
                      <X className="size-3.5" />
                    </Button>
                  </div>
                </li>
              );
            })}
          </ol>
          <h3 className={cn(eyebrowVariants(), "mb-2 mt-5")}>
            Add a destination
          </h3>
          <Input
            aria-label="Find footer destinations"
            placeholder="Find a setting or destination…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <div className="-mx-2 mt-1.5 flex flex-col">
            {available.map((action) => (
              <button
                key={action.id}
                type="button"
                aria-label={`Pin ${action.label}`}
                className="flex h-8 w-full items-center gap-2.5 rounded-sm px-2 text-left text-body-sm transition-colors duration-150 hover:bg-sel"
                onClick={() => togglePin(action.id)}
              >
                <action.icon className="size-3.5 text-muted-foreground" />
                <span className="flex-1">{action.label}</span>
                <Plus className="size-3.5 text-subtle-foreground" />
              </button>
            ))}
            {available.length === 0 && (
              <p className="px-2 py-3 text-body-sm text-muted-foreground">
                No matching destinations to add.
              </p>
            )}
          </div>
        </div>
        <div className="flex items-center justify-between px-6 pt-3 pb-5">
          <Button variant="secondary" size="sm" onClick={reset}>
            <RotateCcw className="size-3.5" />
            Restore defaults
          </Button>
          <Button onClick={() => onOpenChange(false)}>
            Done
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
