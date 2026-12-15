import {
  createContext,
  isValidElement,
  useContext,
  useMemo,
  type ComponentProps,
  type ReactNode,
} from "react";
import { useReducedMotionConfig } from "motion/react";
import type { ExtraProps } from "streamdown";
import {
  defaultRemarkPlugins,
  Streamdown,
  type AnimateOptions,
  type Components,
} from "streamdown";

import { useChatCodePlugin } from "@/hooks/use-chat-code-plugin";
import { DURATION } from "@/lib/motion";
import {
  CHAT_LINK_FAVICON_TAG,
  rehypeRichExternalLinks,
} from "@/lib/agent-chat/rich-links";
import {
  CHAT_LOCAL_IMAGE_TAG,
  rehypeLocalImageLinks,
} from "@/lib/agent-chat/local-image-links";
import {
  CHAT_FILE_LINK_TAG,
  rehypeChatFileLinks,
  resolveChatFileLink,
} from "@/lib/agent-chat/file-links";
import { textReferencePaths } from "@/lib/agent-chat/reference-cwd";
import { rehypeSelectionSafeText } from "@/lib/agent-chat/selection-safe-text";
import { cn } from "@/lib/utils";
import { selectChatCodeWrap, useSettingsStore } from "@/stores/settings-store";
import type { RetainedReplyImage } from "@/tauri/events";
import { ChatMarkdownStreamingContext } from "./chat-markdown-streaming";
import { useChatMarkdownPassive } from "./chat-markdown-passive";
import {
  CHAT_MARKDOWN_COMPONENTS,
  ChatCodeRendererProvider,
} from "./ChatCodeBlock";
import { ChatMarkdownLink } from "./ChatMarkdownLink";
import { MarkdownLinkFavicon } from "./MarkdownLinkFavicon";
import { MarkdownLocalImage, RetainedImagesProvider } from "./MarkdownLocalImage";
import { MarkdownFileLink } from "./MarkdownFileLink";
import {
  ChatFileLinkContext,
  useChatFileLinkContext,
} from "./chat-file-link-context";

/**
 * Shared markdown renderer for chat surfaces (assistant messages,
 * plan proposals).
 *
 * Streaming renderer: `streamdown` (the drop-in react-markdown
 * replacement shadcn's AI Elements are built on). `parseIncompleteMarkdown`
 * closes unterminated fences / emphasis / lists mid-stream so a
 * half-arrived token never flashes broken markup. We keep the same
 * GFM-only plugin set the previous react-markdown renderer used
 * (no math/KaTeX).
 *
 * Fenced code blocks are syntax-highlighted by streamdown's shiki `code`
 * plugin, themed from the terminal ANSI palette via `useChatCodePlugin`
 * so chat code matches the file editor and terminal panes.
 *
 * Codemux supplies the fenced-code shell through Streamdown's component
 * overrides while leaving Markdown parsing and incomplete-fence repair to
 * Streamdown. The prose chain below therefore *neutralizes* the typography
 * plugin's `pre`/`code` defaults; `ChatCodeBlock.tsx` and the design-token
 * rules under `.chat-markdown` own the actual card. Styling `pre` here again
 * would stack extra border/background/padding inside that shell.
 *
 * Built on `@tailwindcss/typography` (registered as a `@plugin` in
 * `globals.css`). The `prose` class provides a typography stack;
 * Tailwind's `prose-*` variants tune per-element styling in one
 * place here. Plugin defaults target long-form articles (blog-post
 * density) so the override chain below pulls margins tighter, maps
 * code / quotes / tables to our design tokens (`--muted`,
 * `--border`, `--foreground`), and forces list markers inside the
 * list's own padding so they never bleed through a parent card
 * border.
 *
 * To tweak the prose rhythm or colors, edit the class chain in
 * `proseClasses` — no CSS file edit needed.
 */

const proseClasses = [
  "prose prose-sm dark:prose-invert max-w-none",
  "prose-headings:text-foreground",
  "prose-p:text-foreground",
  "prose-li:text-foreground",
  "prose-strong:text-foreground",
  "prose-blockquote:text-muted-foreground prose-blockquote:border-line-strong",
  "prose-hr:border-line",
  "prose-a:text-foreground prose-a:underline prose-a:underline-offset-2 prose-a:decoration-muted-foreground/60 hover:prose-a:decoration-foreground",
  "prose-p:my-2 prose-p:leading-relaxed",
  "prose-headings:mt-4 prose-headings:mb-2 prose-headings:leading-snug",
  "prose-h1:text-[1.05em] prose-h2:text-[1.05em] prose-h3:text-body-lg prose-h4:text-body-lg",
  "prose-ul:my-2 prose-ol:my-2",
  "prose-li:my-0.5 prose-li:leading-relaxed",
  "prose-ul:pl-6 prose-ol:pl-6",
  "marker:text-muted-foreground",
  "prose-code:before:content-none prose-code:after:content-none prose-code:font-normal",
  "prose-pre:m-0 prose-pre:p-0 prose-pre:bg-transparent prose-pre:text-inherit prose-pre:rounded-none prose-pre:border-0 prose-pre:leading-snug",
  "prose-table:my-3 prose-table:text-[0.9em]",
  "prose-th:px-3 prose-th:py-1.5 prose-th:bg-soft prose-th:font-semibold prose-th:text-foreground prose-th:border prose-th:border-line",
  "prose-td:px-3 prose-td:py-1.5 prose-td:align-top prose-td:text-foreground prose-td:border prose-td:border-line",
  "prose-blockquote:not-italic prose-blockquote:font-normal prose-blockquote:border-l-2 prose-blockquote:pl-3 prose-blockquote:my-2",
  "[&_*]:break-words",
].join(" ");

// Line numbers are an editor affordance; chat snippets are quotes, not
// files, and the gutter competes with the prose column. Tables keep their
// full control set — only the code block's chrome is trimmed.
const controls = {
  code: false,
  table: { copy: true, download: true, fullscreen: true },
} as const;

// Passing `remarkPlugins` *replaces* Streamdown's defaults, so the fence
// metadata plugin that populates `node.properties.metastring` (read by
// `ChatCodeBlock` for `title=` / bare-filename captions) has to be named
// explicitly. It is Streamdown's own `codeMeta`, composed out of the exported
// `defaultRemarkPlugins` rather than reimplemented here, so an upstream fix
// arrives with the dependency bump instead of drifting from a local copy.
// GFM is likewise upstream's; math/KaTeX stays out.
const remarkPlugins = [defaultRemarkPlugins.gfm, defaultRemarkPlugins.codeMeta];

const InsideMarkdownLink = createContext(false);

function MarkdownAnchor(props: ComponentProps<typeof ChatMarkdownLink>) {
  return (
    <InsideMarkdownLink.Provider value={true}>
      <ChatMarkdownLink {...props} />
    </InsideMarkdownLink.Provider>
  );
}

function LocalImageElement(props: Record<string, unknown> & { children?: ReactNode }) {
  const insideLink = useContext(InsideMarkdownLink);
  if (insideLink) {
    return String(props.caption || props.path || "Image");
  }
  return <MarkdownLocalImage {...props} />;
}

function FileLinkElement({ sourceHref, ...props }: Record<string, unknown>) {
  const { cwd, workspaceCwd } = useChatFileLinkContext();
  const href = String(sourceHref ?? "");
  const meta = resolveChatFileLink(href, cwd, { workspaceCwd });
  const label = plainText(props.children as ReactNode) || meta?.displayPath;
  if (!meta) return (
    <InsideMarkdownLink.Provider value={true}>
      <ChatMarkdownLink {...props} href={href} />
    </InsideMarkdownLink.Provider>
  );
  return <MarkdownFileLink meta={meta}>{label}</MarkdownFileLink>;
}

function InlineSourceReference({
  children,
  className,
  node: _node,
  ...props
}: ComponentProps<"code"> & ExtraProps) {
  void _node;
  const { cwd, workspaceCwd } = useChatFileLinkContext();
  const text = plainText(children);
  const meta = resolveChatFileLink(text, cwd, {
    allowSpaces: false,
    workspaceCwd,
  });
  if (meta) return <MarkdownFileLink meta={meta}>{text}</MarkdownFileLink>;
  return (
    <code {...props} className={className} data-streamdown="inline-code">
      {children}
    </code>
  );
}

function plainText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(plainText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return plainText(node.props.children);
  }
  return "";
}

const markdownComponents: Components = {
  ...CHAT_MARKDOWN_COMPONENTS,
  inlineCode: InlineSourceReference,
  a: MarkdownAnchor,
  img: ImageReference,
  [CHAT_LINK_FAVICON_TAG]: MarkdownLinkFavicon,
  [CHAT_LOCAL_IMAGE_TAG]: LocalImageElement,
  [CHAT_FILE_LINK_TAG]: FileLinkElement,
};

function ImageReference(props: ComponentProps<"img"> | (Record<string, unknown> & ExtraProps)) {
  const { src, alt } = props;
  const href = typeof src === "string" ? src : undefined;
  const label = typeof alt === "string" && alt ? alt : href || "Image reference";
  if (useContext(InsideMarkdownLink)) return label;
  return <ChatMarkdownLink href={href}>{label}</ChatMarkdownLink>;
}

const passiveMarkdownComponents: Components = {
  ...CHAT_MARKDOWN_COMPONENTS,
  a: MarkdownAnchor,
  img: ImageReference,
};
const passiveRehypePlugins = [rehypeSelectionSafeText];

// Newly streamed words fade in over one `quick` beat (styled by
// `.chat-markdown [data-sd-animate]` in globals.css). Streamdown wraps words
// only while `isAnimating` and never inside code; a word keeps its span across
// later frames, so it fades exactly once, and a reopened message renders
// plain. No stagger: words land in per-frame batches, and staggering a batch
// would make the tail of a long frame trail behind the stream.
const streamFade: AnimateOptions = {
  animation: "fadeIn",
  duration: DURATION.quick * 1000,
  easing: "ease-out",
  stagger: 0,
};

const rehypePlugins = [
  rehypeRichExternalLinks,
  rehypeLocalImageLinks,
  rehypeChatFileLinks,
  rehypeSelectionSafeText,
];

export function ChatMarkdown({
  children,
  streaming = false,
  workspaceId,
  cwd,
  workspaceCwd,
  referencePaths,
  retainedImages,
}: {
  children: string;
  streaming?: boolean;
  workspaceId?: string | null;
  cwd?: string | null;
  workspaceCwd?: string | null;
  referencePaths?: readonly string[];
  retainedImages?: readonly RetainedReplyImage[];
}) {
  const passive = useChatMarkdownPassive();
  const code = useChatCodePlugin();
  const plugins = useMemo(() => ({ code }), [code]);
  const wrap = useSettingsStore(selectChatCodeWrap);
  const reduceMotion = useReducedMotionConfig();
  const inheritedFileContext = useChatFileLinkContext();
  const messagePaths = useMemo(
    () => (streaming ? null : textReferencePaths(children)),
    [children, streaming],
  );
  const baseReferencePaths = referencePaths ?? inheritedFileContext.referencePaths;
  const fileContext = useMemo(
    () => ({
      workspaceId: workspaceId ?? inheritedFileContext.workspaceId,
      cwd: cwd ?? inheritedFileContext.cwd,
      workspaceCwd: workspaceCwd ?? inheritedFileContext.workspaceCwd,
      referencePaths: messagePaths?.length
        ? [...(baseReferencePaths ?? []), ...messagePaths]
        : baseReferencePaths,
    }),
    [
      baseReferencePaths,
      cwd,
      inheritedFileContext.cwd,
      inheritedFileContext.workspaceCwd,
      inheritedFileContext.workspaceId,
      messagePaths,
      workspaceCwd,
      workspaceId,
    ],
  );

  return (
    <ChatFileLinkContext.Provider value={fileContext}>
      <ChatMarkdownStreamingContext.Provider value={streaming}>
        <div className={cn("chat-markdown conversation-text", proseClasses)}>
          <ChatCodeRendererProvider defaultWrap={wrap} highlighter={code}>
            <RetainedImagesProvider images={retainedImages}>
              <Streamdown
                parseIncompleteMarkdown
                remarkPlugins={remarkPlugins}
                rehypePlugins={passive ? passiveRehypePlugins : rehypePlugins}
                plugins={plugins}
                components={passive ? passiveMarkdownComponents : markdownComponents}
                controls={controls}
                lineNumbers={false}
                isAnimating={streaming}
                animated={streaming && !reduceMotion ? streamFade : undefined}
              >
                {children}
              </Streamdown>
            </RetainedImagesProvider>
          </ChatCodeRendererProvider>
        </div>
      </ChatMarkdownStreamingContext.Provider>
    </ChatFileLinkContext.Provider>
  );
}
