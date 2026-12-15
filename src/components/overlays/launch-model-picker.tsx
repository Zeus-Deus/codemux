import { useMemo, useState } from "react";
import { Check, ChevronDown, Star } from "lucide-react";

import {
  Command,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { focusCmdkOnOpen } from "@/components/chat/pickers/focus-cmdk-root";
import { cn } from "@/lib/utils";
import {
  MODEL_SEARCH_THRESHOLD,
  type LaunchModel,
} from "@/lib/launch-models";
import {
  pickerFavoriteKey,
  usePickerFavorites,
} from "@/stores/picker-favorites-store";
import type { AgentChatProviderKind } from "@/tauri/types";

interface Props {
  providerKind: AgentChatProviderKind | null;
  models: LaunchModel[];
  loading?: boolean;
  selectedModel: string | null;
  onModelChange: (model: string | null) => void;
  triggerClassName?: string;
}

/** Overrides cmdk's `no-scrollbar` default so a 400-model list has a real,
 *  draggable scrollbar instead of a silently-clipped list. One mechanism —
 *  `.thin-scrollbar` in globals.css — rather than a second hand-rolled
 *  WebKit recipe: the two rendered differently on WebKitGTK. */
const SCROLLBAR = "thin-scrollbar";

function SuppressAutoCheck() {
  return <span data-slot="command-shortcut" className="hidden" aria-hidden />;
}

function matchesQuery(model: LaunchModel, query: string): boolean {
  if (!query) return true;
  const q = query.toLowerCase();
  return (
    model.id.toLowerCase().includes(q) ||
    model.label.toLowerCase().includes(q) ||
    (model.subProvider ?? "").toLowerCase().includes(q)
  );
}

export function LaunchModelPicker({
  providerKind,
  models,
  loading,
  selectedModel,
  onModelChange,
  triggerClassName,
}: Props) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");

  const favoritesArray = usePickerFavorites((s) => s.favorites);
  const toggleFavorite = usePickerFavorites((s) => s.toggle);

  const favoritesSet = useMemo(
    () => new Set(favoritesArray),
    [favoritesArray],
  );
  const showFavorites = providerKind !== null;
  const showSearch = models.length > MODEL_SEARCH_THRESHOLD;

  const filtered = useMemo(
    () => models.filter((m) => matchesQuery(m, query)),
    [models, query],
  );

  const { favorites, grouped } = useMemo(() => {
    const favs: LaunchModel[] = [];
    const rest: LaunchModel[] = [];
    for (const m of filtered) {
      const isFav =
        providerKind !== null &&
        favoritesSet.has(pickerFavoriteKey(providerKind, m.id));
      (isFav ? favs : rest).push(m);
    }
    const groups = new Map<string, LaunchModel[]>();
    for (const m of rest) {
      const key = m.subProvider ?? "";
      const bucket = groups.get(key);
      if (bucket) bucket.push(m);
      else groups.set(key, [m]);
    }
    return { favorites: favs, grouped: [...groups.entries()] };
  }, [filtered, favoritesSet, providerKind]);

  const selectedModelLabel = useMemo(() => {
    if (!selectedModel) return "Default";
    return models.find((m) => m.id === selectedModel)?.label ?? selectedModel;
  }, [models, selectedModel]);

  const renderChoiceRow = (
    key: string,
    value: string,
    label: string,
    isSelected: boolean,
    onPick: () => void,
  ) => (
    <CommandItem
      key={key}
      value={value}
      data-checked={isSelected ? "true" : undefined}
      onSelect={onPick}
      className={cn(
        "gap-2",
        isSelected && "bg-sel",
      )}
    >
      <SuppressAutoCheck />
      <span
        className={cn(
          "flex-1 truncate",
          isSelected ? "font-semibold text-foreground" : "text-foreground",
        )}
      >
        {label}
      </span>
      <span className="flex size-5 shrink-0 items-center justify-center">
        {isSelected ? <Check className="size-3.5 text-foreground" /> : null}
      </span>
    </CommandItem>
  );

  const renderModelRow = (model: LaunchModel) => {
    const isSelected = selectedModel === model.id;
    const isFav =
      providerKind !== null &&
      favoritesSet.has(pickerFavoriteKey(providerKind, model.id));
    return (
      <CommandItem
        key={model.id}
        value={`model:${model.id}`}
        data-checked={isSelected ? "true" : undefined}
        onSelect={() => {
          onModelChange(model.id);
          setOpen(false);
        }}
        className={cn(
          "gap-2",
          isSelected && "bg-sel",
        )}
      >
        <SuppressAutoCheck />
        <div className="flex min-w-0 flex-1 flex-col">
          <span
            className={cn(
              "truncate",
              isSelected ? "font-semibold text-foreground" : "text-foreground",
            )}
          >
            {model.label}
          </span>
          {model.subProvider ? (
            <span className="truncate text-caption text-subtle-foreground">
              {model.subProvider}
            </span>
          ) : null}
        </div>
        {showFavorites ? (
          <button
            type="button"
            aria-label={isFav ? "Unfavorite model" : "Favorite model"}
            className="flex size-5 shrink-0 items-center justify-center rounded-sm transition-colors duration-100 hover:bg-sel"
            onClick={(e) => {
              e.stopPropagation();
              if (providerKind) toggleFavorite(providerKind, model.id);
            }}
            onPointerDown={(e) => e.stopPropagation()}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <Star
              className={cn(
                "size-3.5",
                isFav
                  ? "fill-current text-foreground"
                  : "text-subtle-foreground",
              )}
            />
          </button>
        ) : (
          <span className="flex size-5 shrink-0 items-center justify-center">
            {isSelected ? <Check className="size-3.5 text-foreground" /> : null}
          </span>
        )}
      </CommandItem>
    );
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label="Select model"
          className={cn(
            "inline-flex h-6.5 items-center gap-1.5 rounded-sm px-1.75 text-label text-muted-foreground transition-colors duration-100 hover:bg-sel hover:text-foreground",
            triggerClassName,
          )}
        >
          <span className="max-w-[150px] truncate">{selectedModelLabel}</span>
          <ChevronDown className="ml-auto size-3 text-subtle-foreground" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        className="w-[300px] p-0"
        align="start"
        onOpenAutoFocus={focusCmdkOnOpen}
      >
        <Command shouldFilter={false}>
          {showSearch ? (
            <CommandInput
              value={query}
              onValueChange={setQuery}
              placeholder={`Search ${models.length} models…`}
            />
          ) : null}
          <CommandList
            className={cn("max-h-[340px] overflow-y-auto", SCROLLBAR)}
            onWheel={(e) => e.stopPropagation()}
          >
            <CommandGroup>
              {renderChoiceRow(
                "default-all",
                "default:__all__",
                "Default",
                selectedModel === null,
                () => {
                  onModelChange(null);
                  setOpen(false);
                },
              )}
            </CommandGroup>

            {loading && models.length === 0 ? (
              <div className="px-3 py-6 text-center text-label text-subtle-foreground">
                Loading models…
              </div>
            ) : null}

            {!loading && models.length === 0 ? (
              <div className="px-3 py-6 text-center text-label text-subtle-foreground">
                No models available
              </div>
            ) : null}

            {models.length > 0 && filtered.length === 0 ? (
              <div className="px-3 py-6 text-center text-label text-subtle-foreground">
                No models match &quot;{query}&quot;
              </div>
            ) : null}

            {favorites.length > 0 ? (
              <CommandGroup heading="Favorites">
                {favorites.map(renderModelRow)}
              </CommandGroup>
            ) : null}

            {grouped.map(([subProvider, list]) => (
              <CommandGroup
                key={subProvider || "models"}
                heading={
                  subProvider ||
                  (favorites.length > 0 ? "Models" : undefined)
                }
              >
                {list.map(renderModelRow)}
              </CommandGroup>
            ))}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
