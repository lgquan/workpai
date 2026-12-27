import type { ChatFlowOwnerProps, UsePresentation } from '@deepseek-ai/dsh-client-ui-chat/client';
import type { ClientRequire } from './contracts.js';
import type { UiRuntime } from './runtime.js';
import type { createChangesStore } from './session-panel-store.js';

type DynamicRequire = ((name: string) => any) & { async(name: string): Promise<any> };

interface ExternalSkill {
  source: string;
  path: string;
  revision?: string;
  changed?: boolean;
  status: 'ready' | 'unavailable';
}

interface UnlinkedSkill {
  id: string;
  name: string;
  path: string;
}

function createViews(require: ClientRequire, window: Window, runtime: UiRuntime, changes?: ReturnType<typeof createChangesStore>) {
    // DSH extends the injected module surface at runtime. Keep that dynamic
    // boundary local while the public loader and service chunks stay typed.
    const runtimeRequire = require as unknown as DynamicRequire;
    const {
      uiText,
      markdownLabels,
      useUiLocale,
      unattendedReminders,
      request: hostRequest,
      conversationStores,
      conversationStore,
      useConversationSnapshot,
      refreshConversationSnapshot,
      retainRegisteredSession,
      withWorkerMessageTime: withWorkerMessageTime2,
      marinaReplyImages: marinaReplyImages2,
      hasCurrentTurn: hasCurrentTurn2,
      completedProjectReply: completedProjectReply2,
      observeProjectReply: observeProjectReply2
    } = runtime;
    // The host HTTP router uses endpoint-specific payloads. Keep the transport
    // call dynamic here and narrow each payload where the UI consumes it.
    const request = hostRequest as (path?: string, method?: string, body?: unknown, signal?: AbortSignal) => Promise<any>;
    const { Component, Fragment, cloneElement, createContext, createElement: h, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } = runtimeRequire("react");
    const { createSnapshotStore } = runtimeRequire("@deepseek-ai/dsh-client-store");
    const {
      Button,
      IconChecklistOutlineRegular,
      IconCheckOutlineRegular,
      IconChevronDownOutlineRegular,
      IconClockOutlineRegular,
      IconCodeOutlineRegular,
      IconCloseOutlineRegular,
      IconCopyOutlineRegular,
      IconCordisPluginOutlineRegular,
      IconEllipsisOutlineRegular,
      IconNewChatOutlineRegular,
      IconEditOutlineRegular,
      IconEyeOutlineRegular,
      IconFlatListOutlineRegular,
      IconLayersOutlineRegular,
      IconLinkOutlineRegular,
      IconFolderCloseRegular,
      IconFolderOpenRegular,
      IconFolderOpenOutlineRegular,
      IconChevronUpOutlineRegular,
      IconChevronsUpDownOutlineRegular,
      IconPanelLeftOutlineRegular,
      IconPlusOutlineRegular,
      IconSearchOutlineRegular,
      IconUploadOutlineRegular,
      IconTrashOutlineRegular,
      IconUsersOutlineRegular,
      MarkdownText,
      Menu,
      Modal,
      StateDot,
      Switch,
      Tooltip,
      useClipboardCopy
    } = runtimeRequire("@deepseek-ai/dsh-client-ui-primitives");
    const marketPanelId = "skill-market";
    const knowledgePanelId = "knowledge-library";
    const legacyMembersTabKind = "workpai-session-experts";
    const isGlobalChat = (id) => window.isWorkPaiGlobalRouter?.(id);
    const WorkerControlsContext = createContext(null);
    const MainChatSessionContext = createContext(null);
    const DirectProjectContext = createContext(null);
    const TaskReferenceContext = createContext(null);
    const projectTaskView = "workpai-project-tasks";
    const memoryView = "workpai-workspace-memory";
    const historicalMemorySource = createSnapshotStore(null);
    const emptySource = { subscribe: () => () => {
    }, getSnapshot: () => void 0 };
    const isClaudeSession = (id) => id?.startsWith("workpai-claude-");
    const taskType = "plugin:workpai-worker/task";
    const taskNodeKind = "worker-task";
    const taskReferenceType = "plugin:workpai/task-question-references";
    const taskReferenceKind = "workpai-task-question-references";
    const statusLabels = {
      get queued() {
        return uiText("排队中", "Queued");
      },
      get starting() {
        return uiText("正在启动", "Starting");
      },
      get running() {
        return uiText("执行中", "Running");
      },
      get completed() {
        return uiText("已完成", "Completed");
      },
      get failed() {
        return uiText("失败", "Failed");
      },
      get cancelled() {
        return uiText("已取消", "Cancelled");
      },
      get transferred() {
        return uiText("已转交", "Transferred");
      },
      get interrupted() {
        return uiText("已中断", "Interrupted");
      }
    };
    function SkillMenu({ items, label, onSelect, portal }) {
      const [open, setOpen] = useState(false);
      return h(Menu, {
        open,
        items,
        portal,
        align: "end",
        listClassName: "workpai-skill-menu workpai-glass-menu",
        onClose: () => setOpen(false),
        onSelect: (action) => {
          setOpen(false);
          onSelect(action);
        },
        anchor: h("button", {
          type: "button",
          className: "workpai-skill-icon-button",
          "aria-label": label,
          "aria-haspopup": "menu",
          "aria-expanded": open,
          onClick: () => setOpen(!open)
        }, h(IconEllipsisOutlineRegular, { size: 18, "aria-hidden": true }))
      });
    }
    const skillMarketPath = (id) => "/skill-market?id=" + encodeURIComponent(id);
    const skillTrialSource = "workpai-skill";
    const externalNames = new Map<string, string>();
    const skillLabel = (id: string) => externalNames.get(id) ?? id.replace(/^ext_[a-f0-9]{16}-([a-z0-9][a-z0-9_-]{0,42})$/u, "$1");
    // DSH renders the submitted text before the WorkPai history projection arrives.
    // Change only the bubble's copy, never the prompt or the editable queue.
    function pendingSkillText<T extends { text: string }>(part: T) {
      if (!part.text.includes("@技能:ext_")) return part;
      const text = part.text.replace(/(^|\s)@技能:(ext_[a-z0-9_-]+)(?=\s|$)/gu,
        (_, space, id) => space + "@技能:" + skillLabel(id));
      return text === part.text ? part : { ...part, text };
    }
    function pendingSkillInput(input: ChatFlowOwnerProps["pendingInputs"][number]) {
      if ("requestId" in input) return pendingSkillText(input);
      return { ...input, content: input.content.map(block => block.type === "text" ? pendingSkillText(block) : block) };
    }
    const skillReference = (skill) => ({ source: skillTrialSource, ref: skill.id, label: skill.name, clipboardText: "@" + skill.name });
    const blockedSkill = (skill) => skill.external?.status === "unavailable";
    const canTrySkill = (skill) => skill.installed && skill.enabled && !blockedSkill(skill);
    const removeSkillLabel = (skill) => skill.external ? uiText("解除引用", "Unlink") : uiText("删除", "Delete");
    function registerSkillTrials(inputTriggers) {
      return inputTriggers.registerSource({
        trigger: "@",
        name: skillTrialSource,
        candidates: async () => [],
        onPick: () => void 0,
        codec: {
          clipboardText: (id) => "@" + skillLabel(id),
          async serialize(id, signal) {
            const { skills } = await request("/skill-market", "GET", void 0, signal);
            const skill = skills.find(item => item.id === id);
            if (skill && blockedSkill(skill)) {
              throw new Error(uiText("{0} 的来源不可用，请检查来源目录或移除标签后再发送。", "The source for {0} is unavailable. Check the source folder or remove the tag before sending.", skill.name));
            }
            if (!skill || !canTrySkill(skill)) {
              throw new Error(uiText("此技能当前不可用，请启用技能或移除标签后再发送。", "This skill is unavailable. Enable it or remove the tag before sending."));
            }
            // Slash selections and restored drafts can bypass the market page.
            if (skill.external) externalNames.set(id, skill.name);
            return " @技能:" + id + " ";
          }
        }
      });
    }
    async function projectKnowledgeLibraries(sessionId, signal) {
      const response = await fetch("/api/project-composer/knowledge?sessionId=" + encodeURIComponent(sessionId), { signal });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || uiText("暂时无法读取当前项目的知识库。", "Could not load knowledge bases for this project."));
      return data.libraries;
    }
    function registerKnowledgePicker(inputTriggers) {
      return inputTriggers.registerSource({
        trigger: "/",
        name: "workpai-knowledge",
        order: 30,
        showGroupTitle: false,
        composerOnly: true,
        async candidates({ sessionId }, { signal }) {
          const libraries = await projectKnowledgeLibraries(sessionId, signal);
          return libraries.map((library) => ({
            name: library.name,
            description: library.description,
            detail: uiText("{0} 篇笔记", library.count === 1 ? "{0} note" : "{0} notes", library.count),
            section: uiText("知识库", "Knowledge base"),
            value: library.id
          }));
        },
        onPick({ candidate }) {
          return { insert: {
            source: "workpai-knowledge",
            ref: candidate.value,
            label: candidate.name,
            clipboardText: "@" + candidate.name
          } };
        },
        codec: {
          clipboardText: (ref) => "@" + ref,
          async serialize(ref, signal, { sessionId }) {
            const libraries = await projectKnowledgeLibraries(sessionId, signal);
            const library = libraries.find((item) => item.id === ref);
            if (!library) throw new Error(uiText("此知识库已删除或授权已撤销，请移除标签后再发送。", "This knowledge base was deleted or access was revoked. Remove the tag before sending."));
            return `
请优先查阅知识库 ${JSON.stringify(library.name)}，检索或读取时使用 libraryId ${library.id}。
`;
          }
        }
      });
    }
    function localizedSystemSkill(skill: { id: string; name: string; description: string; markdown: string; source?: "claude-sdk" }) {
      switch (skill.id) {
        case "skill-creator":
          return { ...skill, name: skill.id,
            description: uiText(skill.description, "Save and verify a reusable workflow with templates, reference files and scripts.") };
        case "skill-installer":
          return { ...skill, name: skill.id,
            description: uiText(skill.description, "Browse and install market skills or import a local package or public link.") };
        case "workpai-help":
          return { ...skill, name: skill.id,
            description: uiText(skill.description, "Find features, instructions and troubleshooting steps in the guide for this version.") };
        case "task-settings":
          return { ...skill, name: skill.id,
            description: uiText(skill.description, "Compare available models and reasoning levels for speed, cost and quality.") };
        case "independent-review":
          return { ...skill, name: skill.id,
            description: uiText(skill.description, "Check code, documents or spreadsheets against requirements and report evidence and gaps.") };
        case "office":
          return { ...skill, name: skill.id,
            description: uiText(skill.description, "Create and edit Word, PowerPoint, and Excel files and check the results.") };
        case "diagnose-windows-sandbox-acl":
          return { ...skill, name: skill.id,
            description: uiText(skill.description, "On Windows, diagnose and repair unexpected workspace permission errors with your approval.") };
        case "computer-use":
          return { ...skill, name: skill.id,
            description: uiText(skill.description, "Inspect and operate controls in a Windows app you specify and verify the result.") };
        case "run":
          return { ...skill, name: skill.id,
            description: uiText(skill.description, "Start a project and verify how the app behaves."),
            markdown: uiText(skill.markdown, "Follow the project’s startup instructions and check the interface or behavior after a change. To operate a window, Worker needs you to specify the target and must follow the conversation’s permissions.") };
        case "dataviz":
          return { ...skill, name: skill.id,
            description: uiText(skill.description, "Design charts, dashboards and data visualizations."),
            markdown: uiText(skill.markdown, "Choose a chart that fits the data and the reader’s question. Check units, scales and labels for accuracy and readability.") };
        case "code-review":
          return { ...skill, name: skill.id,
            description: uiText(skill.description, "Review code changes for bugs and regressions."),
            markdown: uiText(skill.markdown, "Check the specified changes for correctness and report each issue’s location, impact and evidence. You can also use a personal skill with the same name separately.") };
        case "simplify":
          return { ...skill, name: skill.id,
            description: uiText(skill.description, "Simplify changes and improve code reuse and efficiency."),
            markdown: uiText(skill.markdown, "Find duplicate logic and unnecessary complexity within the scope of your request. Edits follow the conversation’s permissions.") };
        default:
          return { ...skill, name: skill.id };
      }
    }
    function externalSubtitle(external: ExternalSkill) {
      const source = external.source.split(/[\\/]/u).filter(Boolean).slice(-2).join("/");
      const status = external.status === "unavailable" ? uiText("来源不可用", "Source unavailable")
        : external.changed ? uiText("变更待确认", "Review changes") : null;
      return h("span", { className: "workpai-skill-source", "data-status": external.status },
        h("span", { title: external.source }, source),
        status && h("span", { title: status }, status));
    }
    function externalInfo(external: ExternalSkill) {
      return h("dl", { className: "workpai-skill-metadata" },
        h("dt", null, uiText("来源", "Source")), h("dd", null, external.source),
        h("dt", null, uiText("实际目录", "Skill folder")), h("dd", null, external.path));
    }
    function SkillMarket({ startTrial, catalog }) {
      useUiLocale();
      const { Catalog, CatalogCard, CatalogSwitch, useCatalogView } = catalog;
      const view = useCatalogView();
      const catalogRequest = useRef(null);
      const [catalogSkills, setSkills] = useState(null);
      const [systemSkills, setSystemSkills] = useState([]);
      const [detached, setDetached] = useState([]);
      const system = systemSkills.map(localizedSystemSkill);
      const builtIn = view.tab === "system";
      const skills = catalogSkills?.map((skill) => skill.marketplace && skill.id === "liquid-glass" ? { ...skill, description: uiText("使用 Liquid Glass UI 设计 React 液态玻璃界面，提供控件、菜单和弹窗的组件手册与布局指南。", skill.description) } : skill);
      const [pending, setPending] = useState(null);
      const [error, setError] = useState("");
      const [detailId, setDetailId] = useState(null);
      const [markdown, setMarkdown] = useState(null);
      const [deleteSkill, setDeleteSkill] = useState(null);
      const [status, setStatus] = useState("");
      const detail = (builtIn ? system : skills)?.find((skill) => skill.id === detailId);
      const sdkDetail = builtIn && detail?.source === "claude-sdk";
      const detailSource = builtIn ? (sdkDetail ? "Claude Agent SDK" : "WorkPai") : detail?.external ? uiText("外部技能", "External skill") : "Skill";
      const unavailable = detail?.external?.status === "unavailable";
      const fileUnavailable = unavailable || Boolean(detail?.external && !detail.external.revision);
      const installedDetailId = detail?.installed && !unavailable ? detail.id : null;
      const instructions = builtIn ? detail?.markdown : markdown;
      const body = instructions?.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---[^\S\r\n]*(?:\r?\n|$)/, "");
      const market = skills?.filter((skill) => skill.marketplace) ?? [];
      const installed = skills?.filter((skill) => skill.installed) ?? [];
      const categoryOf = (skill) => skill.external ? "external" : skill.marketplace ? skill.category : "custom";
      const categoryNames = {
        "搜索与调研": "Search and research",
        "协作与写作": "Collaboration and writing",
        "审查与测试": "Review and testing",
        "开发与架构": "Development and architecture",
        "需求与规划": "Requirements and planning",
        "开发中": "In development",
        "专项工具": "Specialized tools"
      };
      const categories = [...new Set(market.map(categoryOf))].map((id) => ({ id, label: uiText(String(id), categoryNames[id as keyof typeof categoryNames] ?? String(id)) }));
      if (view.tab === "installed") categories.push({ id: "external", label: uiText("外部技能", "External skills") });
      function updateCatalog(data) {
        externalNames.clear();
        for (const skill of data.skills) if (skill.external) externalNames.set(skill.id, skill.name);
        setSkills(data.skills);
        setDetached(data.externalSources?.detached ?? []);
        if (data.systemSkills) setSystemSkills(data.systemSkills);
      }
      async function load() {
        catalogRequest.current?.abort();
        const controller = new AbortController();
        catalogRequest.current = controller;
        const { signal } = controller;
        setError("");
        try {
          const data = await request("/skill-market", "GET", void 0, signal);
          if (!signal.aborted) updateCatalog(data);
        } catch (failure) {
          if (!signal.aborted) setError(failure.message);
        } finally {
          if (catalogRequest.current === controller) catalogRequest.current = null;
        }
      }
      function selectTab(tab: string) {
        view.selectTab(tab);
        if (tab === "installed" && view.tab !== tab && !pending) void load();
      }
      useEffect(() => {
        void load();
        return () => catalogRequest.current?.abort();
      }, []);
      useEffect(() => {
        if (!installedDetailId) return;
        const controller = new AbortController();
        request("/skill-market/details?id=" + encodeURIComponent(installedDetailId), "GET", void 0, controller.signal).then((data) => {
          if (!controller.signal.aborted) setMarkdown(data.markdown);
        }).catch((failure) => {
          if (!controller.signal.aborted) setError(failure.message);
        });
        return () => controller.abort();
      }, [installedDetailId]);
      function closeDetails() {
        setDetailId(null);
        setMarkdown(null);
        setError("");
        setStatus("");
      }
      async function changeSkill(skill, method, body = undefined, path = skillMarketPath(skill.id)) {
        if (pending) return;
        catalogRequest.current?.abort();
        setError("");
        setPending({ id: skill.id, installing: method === "PUT" && !skill.installed });
        try {
          const payload = skill.external?.revision && body?.enabled ? { ...body, revision: skill.external.revision } : body;
          const data = await request(path, method, payload);
          updateCatalog(data);
          if (method === "DELETE") {
            setDeleteSkill(null);
            closeDetails();
          }
        } catch (failure) {
          setError(failure.message);
        } finally {
          setPending(null);
        }
      }
      function skillSwitch(skill) {
        return h(CatalogSwitch, { item: skill, disabled: Boolean(pending) || (!skill.enabled && blockedSkill(skill)),
          onToggle: (enabled) => changeSkill(skill, "PUT", { enabled }) });
      }
      async function runAction(action, skill) {
        setError("");
        setStatus("");
        try {
          if (action === "delete") {
            setDeleteSkill(skill);
          } else if (action === "copy") {
            await navigator.clipboard.writeText(markdown);
            setStatus(uiText("已复制 Markdown。", "Markdown copied."));
          } else if (action === "try") {
            if (!canTrySkill(skill)) throw new Error(uiText("此技能当前不可用，请检查来源和启用状态。", "This skill is unavailable. Check its source and make sure it is enabled."));
            const { workspaces } = await request();
            await startTrial(workspaces, skillReference(skill));
            closeDetails();
          } else {
            const message = skill.external
              ? await window.officialDesktop.skillFile(skill.id, action, skill.external.revision)
              : await window.officialDesktop.skillFile(skill.id, action);
            if (message) throw new Error(message);
          }
        } catch (failure) {
          setError(failure.message);
        }
      }
      function card(skill) {
        const working = pending?.id === skill.id;
        return h(CatalogCard, {
          key: skill.id,
          item: skill,
          view: view.tab,
          mark: h("span", { className: "workpai-connector-mark", "aria-hidden": true }, h(IconCordisPluginOutlineRegular, { size: 22 })),
          status: !builtIn ? void 0 : skill.source === "claude-sdk" ? uiText("默认可用", "Available") : uiText("默认加载", "Auto-loaded"),
          subtitle: skill.external && externalSubtitle(skill.external),
          description: skill.description,
          pending: working,
          disabled: Boolean(pending),
          toggleDisabled: !skill.enabled && blockedSkill(skill),
          removeLabel: skill.external && removeSkillLabel(skill),
          available: builtIn || (canTrySkill(skill) && !working),
          pendingLabel: working ? pending.installing ? uiText("安装中", "Installing") : uiText("处理中", "Working") : void 0,
          marketStatus: skill.issue ? uiText("需检查", "Check details") : skill.installed ? uiText("已安装", "Installed") : void 0,
          marketWarning: Boolean(skill.issue),
          marketAction: uiText("安装", "Install"),
          onOpen: () => {
            // Keep the reviewed revision stable while the details are open.
            catalogRequest.current?.abort();
            setError("");
            setDetailId(skill.id);
          },
          onMarketAction: () => changeSkill(skill, "PUT", { enabled: true }),
          onToggle: (enabled) => changeSkill(skill, "PUT", { enabled }),
          onMenu: (action) => runAction(action, skill)
        });
      }
      return h(
        "div",
        { className: "workpai-catalog-page" },
        h(Catalog, {
          id: "workpai-skill",
          label: uiText("技能", "Skills"),
          description: builtIn
            ? uiText("系统技能无需安装。点击卡片查看使用说明。", "System skills need no installation. Select a card for details.")
            : uiText("发现和管理项目中可使用的技能", "Discover and manage skills for your projects"),
          view: { ...view, selectTab },
          market,
          installed,
          system,
          categories,
          categoryOf,
          searchFields: (skill) => skill.external
            ? [skill.name, skill.description, skill.external.source, skill.external.path]
            : [skill.name, skill.id, skill.description],
          renderCard: card,
          footer: view.tab === "installed" && view.category === "external" && detached.length > 0 &&
            h("details", { className: "workpai-unlinked-skills" },
              h("summary", null, uiText("已解除引用", "Unlinked skills"), " (", detached.length, ")"),
              detached.map((skill: UnlinkedSkill) => h("div", { key: skill.id },
                h("div", null, skill.name, h("p", null, skill.path)),
                h(Button, { size: "sm", disabled: Boolean(pending),
                  "aria-label": uiText("恢复引用 {0}", "Restore link to {0}", skill.name),
                  onClick: () => changeSkill(skill, "POST", { action: "restore", id: skill.id }, "/skill-market/sources")
                }, uiText("恢复引用", "Restore link"))))),
          ready: Boolean(skills),
          error: !detail && !deleteSkill && error && h("p", { role: "alert", className: "workpai-connector-error" }, error),
          onRetry: load
        }),
        detail && h(
          Modal,
          {
            open: true,
            onClose: closeDetails,
            title: detail.name + uiText(" 详情", " details"),
            headless: true,
            className: "workpai-glass-dialog workpai-skill-dialog" + (builtIn ? " workpai-skill-system" : detail.installed ? "" : " workpai-skill-preview")
          },
          h(
            "div",
            { className: "workpai-skill-dialog-top" },
            h("span", { className: "workpai-connector-mark", "aria-hidden": true }, h(IconCordisPluginOutlineRegular, { size: 22 })),
            h(
              "div",
              { className: "workpai-skill-dialog-controls" },
              detail.installed && skillSwitch(detail),
              detail.installed && h(SkillMenu, { label: uiText("详情更多操作", "More options"), onSelect: (action) => runAction(action, detail), items: [
                { id: "open", label: uiText("打开", "Open"), disabled: fileUnavailable },
                { id: "reveal", label: uiText("在文件资源管理器中显示", "Show in File Explorer"), disabled: fileUnavailable },
                { id: "copy", label: uiText("复制 Markdown", "Copy Markdown"), disabled: unavailable || typeof markdown !== "string" }
              ] }),
              h(
                "button",
                {
                  type: "button",
                  className: "workpai-skill-icon-button",
                  "aria-label": uiText("关闭详情", "Close details"),
                  onClick: closeDetails,
                  "data-modal-autofocus": true
                },
                h(IconCloseOutlineRegular, { size: 18, "aria-hidden": true })
              )
            )
          ),
          h(
            "header",
            { className: "workpai-skill-dialog-summary" },
            h("h2", null, detail.name, " ", h("span", null, detailSource)),
            h("p", null, detail.description),
            sdkDetail && h("p", null, uiText("Worker 会根据任务调用此技能，调用时加载完整说明。", "Worker loads the full instructions when it uses this skill for a task.")),
            detail.external && externalInfo(detail.external),
            detail.external?.changed && h("p", null, uiText("技能来源或内容已更改。请核对后重新启用。",
              "The skill source or contents changed. Review the changes before enabling it again.")),
            detail.marketplace && detail.issue &&
              h("p", null, uiText(detail.issue, "Check the package for missing, changed or outdated files."),
                detail.missing?.length ? " " + detail.missing.join(", ") : ""),
            detail.marketplace && detail.id === "anysearch" && detail.repairable && h("button", {
              type: "button",
              disabled: Boolean(pending),
              onClick: () => changeSkill(detail, "POST", void 0, "/skill-market/repair")
            }, pending ? uiText("正在补齐…", "Restoring…") : uiText("补齐官方文件", "Restore official files"))
          ),
          (builtIn || detail.installed) && h(
            "section",
            { className: "workpai-skill-markdown", "aria-label": uiText("技能说明", "Skill instructions"), tabIndex: 0 },
            unavailable ? uiText("无法读取技能，请检查来源目录。", "Check the source folder to restore access.")
            : instructions !== null ? detail.external ? h("pre", null, body) : h(MarkdownText, {
              text: body,
              labels: markdownLabels,
              omitHtml: true
            }) : !error && h("p", { role: "status" }, uiText("正在读取技能说明…", "Loading skill instructions…"))
          ),
          error && h("p", { className: "workpai-skill-message workpai-worker-error", role: "alert" }, error),
          status && h("p", { className: "workpai-skill-message", role: "status" }, status),
          !builtIn && (detail.installed || !detail.issue) && h(
            "footer",
            { className: "workpai-skill-dialog-footer" },
            detail.installed ? h(
              Fragment,
              null,
              h("button", {
                type: "button",
                className: "workpai-skill-uninstall",
                disabled: Boolean(pending),
                onClick: () => runAction("delete", detail)
              }, removeSkillLabel(detail)),
              h("button", {
                type: "button",
                className: "workpai-skill-try",
                disabled: !canTrySkill(detail) || Boolean(pending),
                onClick: () => runAction("try", detail)
              }, h(IconNewChatOutlineRegular, { size: 17, "aria-hidden": true }), uiText("试用", "Try"))
            ) : h("button", {
              type: "button",
              className: "workpai-skill-try",
              disabled: Boolean(pending),
              onClick: () => changeSkill(detail, "PUT", { enabled: true })
            }, pending ? uiText("安装中…", "Installing…") : uiText("安装", "Install"))
          )
        ),
        deleteSkill && h(
          Modal,
          { open: true, className: "workpai-glass-dialog",
            title: deleteSkill.external ? uiText("解除技能引用？", "Unlink skill?") : uiText("删除技能？", "Delete skill?"),
            closeLabel: uiText("关闭", "Close"), onClose: cancelDelete },
          h(
            "div",
            { className: "workpai-connector-dialog" },
            h("p", null, deleteSkill.external
              ? uiText("WorkPai 将停止使用 {0}，不会删除源文件。可在「外部技能」底部的「已解除引用」中恢复。", "WorkPai will stop using {0} and keep the source files. Restore the link under Unlinked skills at the bottom of External skills.", deleteSkill.name)
              : deleteSkill.name + uiText(" 将从已安装列表中移除，项目会话将无法继续使用此技能。", " will be removed from installed skills and will no longer be available in project chats.")),
            error && h("p", { role: "alert", className: "workpai-connector-error" }, error),
            h(
              "footer",
              null,
              h(Button, { onClick: cancelDelete, disabled: Boolean(pending) }, uiText("取消", "Cancel")),
              h(Button, { onClick: () => changeSkill(deleteSkill, "DELETE"), disabled: Boolean(pending) }, removeSkillLabel(deleteSkill))
            )
          )
        )
      );
      function cancelDelete() {
        if (pending) return;
        setDeleteSkill(null);
        setError("");
      }
    }
    async function update(path, method, body, sessionId) {
      const result = await request(path, method, body);
      await refreshConversationSnapshot(sessionId);
      return result;
    }
    const taskPath = (id) => `/tasks/${encodeURIComponent(id)}`;
    const taskPhase = (task) => task.transferredToTaskId ? "transferred" : task.phase ?? task.status;
    const isActive = (task) => ["queued", "starting", "running"].includes(taskPhase(task));
    const statusLabel = (task) => statusLabels[taskPhase(task)] || taskPhase(task);
    const modelKey = (model) => model ? JSON.stringify([model.provider, model.model]) : "";
    const noAction = () => {
    };
    function groupTaskInteractions(task, key) {
      if (!isActive(task)) return [];
      const [list, first] = key === "approvals" ? ["approvals", "approval"] : ["questions", "question"];
      return task[list] ?? (task[first] ? [task[first]] : []);
    }
    function useAction() {
      const [pending, setPending] = useState(false);
      const [error, setError] = useState("");
      async function run(action) {
        setPending(true);
        setError("");
        try {
          await action();
        } catch (failure) {
          setError(failure.message || uiText("操作失败，请重试。", "Action failed. Try again."));
        } finally {
          setPending(false);
        }
      }
      return { pending, error, run };
    }
    function ErrorMessage({ children }) {
      return children ? h("p", { className: "workpai-worker-error", role: "alert" }, children) : null;
    }
    function Field({ label, help, helpId, children }) {
      return h(
        "label",
        { className: "workpai-worker-field" },
        h("span", null, label),
        children,
        help && h("small", { id: helpId, className: "workpai-worker-muted" }, help)
      );
    }
    function KnowledgeBookIcon({ size = 20 }) {
      return h("svg", {
        width: size,
        height: size,
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        strokeWidth: 1.5,
        strokeLinecap: "round",
        strokeLinejoin: "round",
        "aria-hidden": true
      }, h("path", {
        d: "M12 6.5C9.3 4.7 6.3 4.2 3 5.2v13c3.3-1 6.3-.5 9 1.3 2.7-1.8 5.7-2.3 9-1.3v-13c-3.3-1-6.3-.5-9 1.3v13"
      }));
    }
    const settingsGlyphs = {
      general: "M3 6h3m5 0h10M3 18h10m5 0h3M8.5 3.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 1 0 0-5ZM15.5 15.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 1 0 0-5Z",
      models: "M12 5.5a3 3 0 0 0-6-.4 4 4 0 0 0-2.5 6.4 4.2 4.2 0 0 0 1.8 7.1A3.4 3.4 0 0 0 12 18V5.5a3 3 0 0 1 6-.4 4 4 0 0 1 2.5 6.4 4.2 4.2 0 0 1-1.8 7.1A3.4 3.4 0 0 1 12 18M6 5.1q0 1.9 1.5 2.7M18 5.1q0 1.9-1.5 2.7M3.5 11.5q2.3-1.2 4.2.6M20.5 11.5q-2.3-1.2-4.2.6M5.3 18.6q0-2.1 1.9-3M18.7 18.6q0-2.1-1.9-3",
      "workpai-memory-settings": "M12 2.5 22 8l-10 5.5L2 8l10-5.5ZM2.5 12.5l9.5 5.2 9.5-5.2M2.5 16.8 12 22l9.5-5.2",
      "workpai-robots": "M12 3v4M11 3h2M7 7h10a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3v-7a3 3 0 0 1 3-3ZM2 12v3m20-3v3M9 12v3m6-3v3",
      "workpai-about": "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0M12 11v6M12 7v.25",
      "workpai-diagnostics": "M2 12h5l3-9 4 18 3-9h5"
    };
    function registerSettingsIcon(ctx, id) {
      return ctx.slots.inject("settings.section.icon", () => ctx.slots.register({
        name: "settings.section.icon",
        id
      }, ({ size }) => h("svg", {
        width: size,
        height: size,
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        strokeWidth: 1.7,
        strokeLinecap: "round",
        strokeLinejoin: "round",
        "aria-hidden": true
      }, h("path", { d: settingsGlyphs[id] }))));
    }
    const knowledgeProjectLabels = {
      get heading() {
        return uiText("WorkPai Worker 可检索的项目", "Projects with Worker search access");
      },
      get add() {
        return uiText("添加项目", "Add project");
      },
      get search() {
        return uiText("搜索项目", "Search projects");
      },
      get assigned() {
        return uiText("已授权的项目", "Authorized projects");
      },
      get candidates() {
        return uiText("可添加的项目", "Available projects");
      },
      get empty() {
        return uiText("尚未授权任何项目。", "No projects have access yet.");
      },
      get noMatches() {
        return uiText("未找到匹配的项目。", "No matching projects.");
      },
      get noCandidates() {
        return uiText("暂无可添加的项目。", "No projects available to add.");
      }
    };
    function KnowledgeAccessPicker({ items, selectedIds, setSelectedIds, labels, renderIdentity, pending }) {
      const [adding, setAdding] = useState(false);
      const [query, setQuery] = useState("");
      const addButton = useRef(null);
      const search = useRef(null);
      const pickerId = useId();
      const assigned = items.filter((item) => selectedIds.includes(item.id));
      const candidates = items.filter((item) => !selectedIds.includes(item.id));
      const term = query.trim().toLocaleLowerCase();
      const matches = candidates.filter((item) => item.name.toLocaleLowerCase().includes(term));
      useEffect(() => {
        if (adding) search.current?.focus();
      }, [adding]);
      function addItem(id) {
        setSelectedIds((previous) => previous.includes(id) ? previous : [...previous, id]);
        setAdding(false);
        addButton.current?.focus();
      }
      return h(
        Fragment,
        null,
        h(
          "div",
          { className: "workpai-knowledge-access-header" },
          h("span", null, labels.heading),
          h("button", {
            ref: addButton,
            type: "button",
            disabled: pending,
            "aria-expanded": adding,
            "aria-controls": pickerId,
            onClick() {
              setQuery("");
              setAdding((open) => !open);
            }
          }, h(IconPlusOutlineRegular, { size: 14, "aria-hidden": true }), labels.add)
        ),
        assigned.length ? h("ul", { className: "workpai-knowledge-access-list", "aria-label": labels.assigned }, assigned.map((item) => h(
          "li",
          { key: item.id },
          renderIdentity(item),
          h("button", {
            type: "button",
            title: uiText("移除 ", "Remove ") + item.name,
            "aria-label": uiText("移除 ", "Remove ") + item.name,
            disabled: pending,
            onClick() {
              setSelectedIds((previous) => previous.filter((id) => id !== item.id));
              addButton.current?.focus();
            }
          }, h(IconCloseOutlineRegular, { size: 14, "aria-hidden": true }))
        ))) : h("p", { className: "workpai-worker-muted" }, labels.empty),
        adding && h(
          "div",
          { id: pickerId, className: "workpai-knowledge-access-picker" },
          h("input", {
            ref: search,
            type: "search",
            "aria-label": labels.search,
            placeholder: labels.search,
            value: query,
            disabled: pending,
            onChange: (event) => setQuery(event.target.value),
            onKeyDown(event) {
              if (event.key === "Enter") event.preventDefault();
            }
          }),
          matches.length ? h("ul", { className: "workpai-knowledge-access-list", "aria-label": labels.candidates }, matches.map((item) => h(
            "li",
            { key: item.id },
            h(
              "button",
              { type: "button", disabled: pending, "aria-label": uiText("添加 ", "Add ") + item.name, onClick: () => addItem(item.id) },
              renderIdentity(item),
              h(IconPlusOutlineRegular, { size: 14, "aria-hidden": true })
            )
          ))) : h(
            "p",
            { className: "workpai-worker-muted", role: "status" },
            candidates.length ? labels.noMatches : labels.noCandidates
          )
        )
      );
    }
    function KnowledgeDialog({ action, onSave, onClose }) {
      const { pending, error, run } = useAction();
      const [name, setName] = useState(action.name ?? "");
      const [description, setDescription] = useState(action.description ?? "");
      const [projectIds, setProjectIds] = useState(() => action.projects?.filter((project) => project.selected).map((project) => project.id) ?? []);
      const formId = useId();
      const settings = action.kind === "access";
      const deleting = action.kind === "delete";
      const moving = action.kind === "move";
      const close = () => {
        if (!pending) onClose();
      };
      return h(
        Modal,
        {
          open: true,
          headless: true,
          title: action.title,
          onClose: close,
          className: "workpai-glass-dialog workpai-worker-edit-dialog workpai-knowledge-dialog" + (settings ? " workpai-knowledge-access-dialog" : "")
        },
        h("header", { className: "workpai-worker-edit-header" }, h("h2", null, action.title)),
        h(
          "form",
          { className: "workpai-worker-edit-form", id: formId, onSubmit(event) {
            event.preventDefault();
            if (!pending) void run(() => onSave(settings ? { projectIds } : action.payload?.(name.trim()) ?? {
              name: name.trim(),
              ...action.kind === "library" && { description: description.trim() }
            }));
          } },
          deleting ? h("p", null, action.message) : settings ? h(KnowledgeAccessPicker, {
            items: action.projects,
            selectedIds: projectIds,
            setSelectedIds: setProjectIds,
            labels: knowledgeProjectLabels,
            pending,
            renderIdentity: (project) => h(
              "span",
              { className: "workpai-knowledge-access-worker" },
              h(IconFolderOpenOutlineRegular, { size: 18, "aria-hidden": true }),
              project.name
            )
          }) : moving ? h(Field, { label: uiText("目标文件夹", "Destination folder") }, h("select", {
            value: name,
            disabled: pending,
            "data-modal-autofocus": true,
            onChange: (event) => setName(event.target.value)
          }, h("option", { value: "" }, uiText("根目录", "Root folder")), action.folders.map((folder) => h("option", { key: folder.id, value: folder.id }, folder.label)))) : h(Field, { label: uiText("名称", "Name") }, h("input", {
            required: true,
            value: name,
            maxLength: action.maxLength ?? 80,
            disabled: pending,
            "data-modal-autofocus": true,
            onChange: (event) => setName(event.target.value)
          })),
          action.kind === "library" && h(Field, { label: uiText("简介（可选）", "Description (optional)") }, h("textarea", {
            value: description,
            maxLength: 300,
            rows: 3,
            disabled: pending,
            onChange: (event) => setDescription(event.target.value)
          })),
          h(ErrorMessage, null, error)
        ),
        h(
          "footer",
          { className: "workpai-worker-edit-footer" },
          h("button", { type: "button", disabled: pending, onClick: close, "data-modal-autofocus": deleting || void 0 }, uiText("取消", "Cancel")),
          h(
            "button",
            {
              type: "submit",
              form: formId,
              disabled: pending || !settings && !deleting && !moving && !name.trim(),
              className: deleting ? "workpai-worker-remove-confirm" : "workpai-worker-primary"
            },
            pending ? uiText("处理中…", "Working…") : deleting ? uiText("删除", "Delete") : moving ? uiText("移动", "Move") : uiText("保存", "Save")
          )
        )
      );
    }
    const knowledgeNameOrder = { zh: new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" }), en: new Intl.Collator("en-US", { numeric: true, sensitivity: "base" }) };
    const knowledgeSortOptions = [
      { id: "ascending", get label() {
        return uiText("名称升序", "Name A–Z");
      } },
      { id: "descending", get label() {
        return uiText("名称降序", "Name Z–A");
      } }
    ];
    function KnowledgeFileTree({ detail, documentId, noteAncestors, expanded, sort, disabled, onFolder, onDocument, onMenu }) {
      const branches = /* @__PURE__ */ new Map();
      function branch(id) {
        if (!branches.has(id)) branches.set(id, { folders: [], documents: [] });
        return branches.get(id);
      }
      for (const folder of detail.folders) branch(folder.parentId).folders.push(folder);
      for (const document2 of detail.documents) branch(document2.folderId).documents.push(document2);
      const direction = sort === "descending" ? -1 : 1;
      function rows(id, depth = 0) {
        const { folders, documents } = branch(id);
        folders.sort((a, b) => direction * knowledgeNameOrder[uiText("zh", "en")].compare(a.name, b.name));
        documents.sort((a, b) => direction * knowledgeNameOrder[uiText("zh", "en")].compare(a.title, b.title));
        return h(
          "ul",
          { className: "workpai-knowledge-tree", style: { "--knowledge-tree-indent": depth * 12 + "px" } },
          ...folders.map((folder) => {
            const open = expanded.has(folder.id);
            const containsNote = noteAncestors.has(folder.id);
            return h(
              "li",
              { key: folder.id },
              h(
                "div",
                { className: "workpai-knowledge-tree-row" },
                h(
                  "button",
                  {
                    type: "button",
                    disabled,
                    "aria-expanded": open,
                    "data-note-ancestor": containsNote,
                    title: folder.name,
                    onClick: () => onFolder(folder.id, open),
                    onContextMenu: (event) => onMenu(event, "folder", folder)
                  },
                  h(open ? IconFolderOpenRegular : IconFolderCloseRegular, { size: 16, className: "workpai-knowledge-folder-icon", "aria-hidden": true }),
                  h("span", null, folder.name)
                )
              ),
              open && rows(folder.id, depth + 1)
            );
          }),
          ...documents.map((document2) => h(
            "li",
            { key: document2.id },
            h(
              "div",
              { className: "workpai-knowledge-tree-row workpai-knowledge-file" },
              h(
                "button",
                {
                  type: "button",
                  disabled,
                  "aria-current": documentId === document2.id ? "true" : void 0,
                  title: document2.title,
                  onClick: () => onDocument(document2),
                  onContextMenu: (event) => onMenu(event, "document", document2)
                },
                h("span", null, document2.title)
              )
            )
          ))
        );
      }
      return rows(null);
    }
    function KnowledgeEditor({ cached, text, source, readOnly, onChange, onSave, requestFocus }) {
      const parent = useRef(null);
      const mounted = useRef(null);
      const latest = useRef(null);
      const [attempt, setAttempt] = useState(0);
      const [status, setStatus] = useState("loading");
      latest.current = { text, source, readOnly, onChange, onSave, requestFocus };
      useLayoutEffect(() => {
        mounted.current?.configure(source, readOnly);
      }, [source, readOnly]);
      useEffect(() => {
        let closed = false;
        setStatus("loading");
        void runtimeRequire.async("./client.knowledge-editor-407ab91fe9a6.js").then(({ mountKnowledgeEditor }) => {
          if (closed) return;
          mounted.current = mountKnowledgeEditor(parent.current, {
            ...latest.current,
            cached,
            onChange: (value) => latest.current.onChange(value),
            onSave: () => latest.current.onSave()
          });
          if (latest.current.requestFocus()) mounted.current.focus();
          setStatus("ready");
        }).catch(() => {
          if (!closed) setStatus("error");
        });
        return () => {
          closed = true;
          mounted.current?.destroy();
          mounted.current = null;
        };
      }, [cached, attempt]);
      return h(
        Fragment,
        null,
        h("div", { className: "workpai-knowledge-editor", ref: parent, "data-ready": status === "ready" }),
        status === "loading" && h("p", { className: "workpai-worker-muted", role: "status" }, uiText("正在载入编辑器…", "Loading editor…")),
        status === "error" && h(
          "div",
          { role: "alert" },
          uiText("编辑器加载失败。 ", "Could not load editor. "),
          h("button", { type: "button", onClick: () => setAttempt((count) => count + 1) }, uiText("重试", "Retry"))
        )
      );
    }
    function ResizableDivider({ side, width, min, max, onResize, label, controls }) {
      const drag = useRef(null);
      const direction = side === "left" ? 1 : -1;
      function resize(value) {
        onResize(Math.round(Math.min(max, Math.max(min, value))));
      }
      function onDrag(event) {
        const start = drag.current;
        if (start?.id === event.pointerId) resize(start.width + (event.clientX - start.x) * direction);
      }
      function endDrag(event) {
        if (drag.current?.id !== event.pointerId) return;
        if (event.type === "pointerup") onDrag(event);
        drag.current = null;
        event.currentTarget.removeAttribute("data-dragging");
      }
      return h("div", {
        className: "workpai-worker-divider workpai-knowledge-divider",
        "data-side": side,
        role: "separator",
        tabIndex: 0,
        "aria-orientation": "vertical",
        "aria-label": label,
        "aria-controls": controls,
        "aria-valuemin": min,
        "aria-valuemax": max,
        "aria-valuenow": width,
        onPointerDown(event) {
          if (event.button !== 0 || drag.current) return;
          event.preventDefault();
          event.currentTarget.focus({ preventScroll: true });
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { id: event.pointerId, x: event.clientX, width };
          event.currentTarget.setAttribute("data-dragging", "");
        },
        onPointerMove: onDrag,
        onPointerUp: endDrag,
        onPointerCancel: endDrag,
        onLostPointerCapture: endDrag,
        onKeyDown(event) {
          const next = { ArrowLeft: width - direction * 24, ArrowRight: width + direction * 24, Home: min, End: max };
          if (!Object.hasOwn(next, event.key)) return;
          event.preventDefault();
          resize(next[event.key]);
        }
      });
    }
    function KnowledgePage({ workspaces, sessions }) {
      useUiLocale();
      const [catalog, setCatalog] = useState(null);
      const [selectedId, setSelectedId] = useState(undefined);
      const [detail, setDetail] = useState(null);
      const [folderId, setFolderId] = useState(null);
      const [expanded, setExpanded] = useState(() => /* @__PURE__ */ new Set());
      const [fileSearchOpen, setFileSearchOpen] = useState(false);
      const [fileQuery, setFileQuery] = useState("");
      const [searchExpanded, setSearchExpanded] = useState(null);
      const [fileSort, setFileSort] = useState("ascending");
      const [fileSortOpen, setFileSortOpen] = useState(false);
      const [tabs, setTabs] = useState([]);
      const [activeTab, setActiveTab] = useState(null);
      const [fileMenu, setFileMenu] = useState(null);
      const [saveError, setSaveError] = useState("");
      const [dialog, setDialog] = useState(null);
      const [outlinePreference, setOutlinePreference] = useState(null);
      const [layoutWidth, setLayoutWidth] = useState(0);
      const [preferredFilesWidth, setPreferredFilesWidth] = useState(undefined);
      const [preferredOutlineWidth, setPreferredOutlineWidth] = useState(undefined);
      const [headings, setHeadings] = useState([]);
      const [filesOpen, setFilesOpen] = useState(false);
      const [libraryMenuOpen, setLibraryMenuOpen] = useState(false);
      const [libraryActionsOpen, setLibraryActionsOpen] = useState(false);
      const { pending, error, run } = useAction();
      const upload = useRef(null);
      const fileSearch = useRef(null);
      const fileSearchButton = useRef(null);
      const preview = useRef(null);
      const tabList = useRef(null);
      const layout = useRef(null);
      const focusEditor = useRef(null);
      const editorStates = useRef(/* @__PURE__ */ new Map());
      const writes = useRef(/* @__PURE__ */ new Map());
      const document2 = tabs.find((tab) => tab.key === activeTab);
      const editing = document2?.mode === "edit";
      const compact = layoutWidth <= 850;
      const outlineOpen = outlinePreference ?? !compact;
      const splitFiles = layoutWidth > 620;
      const splitOutline = outlineOpen && !compact;
      const minFiles = 168;
      const minOutline = 150;
      const sideSpace = Math.floor(layoutWidth) - 320;
      const defaultFiles = 272;
      const defaultOutline = Math.min(220, Math.round(layoutWidth * 0.21));
      const filesWidth = Math.max(minFiles, Math.min(
        preferredFilesWidth ?? defaultFiles,
        sideSpace - (splitOutline ? minOutline : 0)
      ));
      const outlineWidth = Math.max(minOutline, Math.min(preferredOutlineWidth ?? defaultOutline, sideSpace - filesWidth));
      const selected = catalog?.find((library) => library.id === selectedId) ?? catalog?.[0];
      const path = selected && "/knowledge/" + selected.id;
      const locked = pending;
      const tree = detail?.id === selected?.id ? detail : null;
      const foldersById = new Map<string, { id: string; parentId?: string }>(tree?.folders.map((folder) => [folder.id, folder] as const) ?? []);
      const noteAncestors = new Set(folderAncestors(document2?.folderId).map((folder) => folder.id));
      const searchTerm = fileQuery.trim().toLocaleLowerCase();
      const visibleTree = useMemo(() => {
        if (!tree || !searchTerm) return tree;
        const matches = /* @__PURE__ */ new Set();
        function includePath(id) {
          for (let current = id; current && !matches.has(current); current = foldersById.get(current)?.parentId) {
            matches.add(current);
          }
        }
        for (const folder of tree.folders) {
          if (folder.name.toLocaleLowerCase().includes(searchTerm)) includePath(folder.id);
        }
        const documents = tree.documents.filter((note) => note.title.toLocaleLowerCase().includes(searchTerm));
        for (const note of documents) includePath(note.folderId);
        return { folders: tree.folders.filter((folder) => matches.has(folder.id)), documents };
      }, [tree, searchTerm]);
      const visibleFolderIds = visibleTree?.folders.map((folder) => folder.id) ?? [];
      const openFolders = searchTerm ? searchExpanded ?? new Set(visibleFolderIds) : expanded;
      const setOpenFolders = searchTerm ? setSearchExpanded : setExpanded;
      const allExpanded = visibleFolderIds.length > 0 && visibleFolderIds.every((id) => openFolders.has(id));
      useEffect(() => {
        if (fileSearchOpen) fileSearch.current?.focus();
      }, [fileSearchOpen]);
      function folderAncestors(id) {
        const folders = [];
        for (let folder = foldersById.get(id); folder; folder = foldersById.get(folder.parentId)) folders.push(folder);
        return folders;
      }
      async function refreshCatalog() {
        setCatalog((await request("/knowledge")).libraries);
      }
      function refreshTree() {
        return request(path).then(setDetail);
      }
      useEffect(() => {
        void run(refreshCatalog);
      }, []);
      useEffect(() => () => {
        for (const id of writes.current.keys()) void flush(id).catch(() => {
        });
      }, []);
      useLayoutEffect(() => {
        const element = layout.current;
        const measure = () => setLayoutWidth(element.getBoundingClientRect().width);
        const observer = new ResizeObserver(measure);
        observer.observe(element);
        measure();
        return () => observer.disconnect();
      }, []);
      useLayoutEffect(() => {
        const list = tabList.current;
        const tab = list?.querySelector('[data-active="true"]');
        if (!tab) return;
        const viewport = list.getBoundingClientRect();
        const bounds = tab.getBoundingClientRect();
        if (bounds.left < viewport.left) list.scrollLeft += bounds.left - viewport.left;
        else if (bounds.right > viewport.right) list.scrollLeft += bounds.right - viewport.right;
      }, [activeTab]);
      useEffect(() => {
        if (!path) return;
        const controller = new AbortController();
        void run(async () => {
          try {
            const library = await request(path, "GET", void 0, controller.signal);
            if (!controller.signal.aborted) setDetail(library);
          } catch (error2) {
            if (!controller.signal.aborted) throw error2;
          }
        });
        return () => controller.abort();
      }, [path]);
      useLayoutEffect(() => {
        const container = preview.current;
        const updateHeadings = () => setHeadings((Array.from(container?.querySelectorAll("h1,h2,h3,h4,h5,h6") ?? []) as HTMLElement[]).map((element) => ({
          element,
          level: Number(element.tagName[1]),
          label: element.textContent.trim()
        })));
        updateHeadings();
        if (!container) return;
        const observer = new MutationObserver(updateHeadings);
        observer.observe(container, { childList: true, subtree: true });
        return () => observer.disconnect();
      }, [document2?.id, document2?.text, editing]);
      function switchLibrary(id) {
        setSelectedId(id);
        editorStates.current.clear();
        focusEditor.current = null;
        setTabs([]);
        setActiveTab(null);
        setFolderId(null);
        setExpanded(/* @__PURE__ */ new Set());
        setFileSearchOpen(false);
        updateFileQuery("");
      }
      function updateFileQuery(query) {
        setFileQuery(query);
        setSearchExpanded(null);
      }
      function toggleFileSearch() {
        if (fileSearchOpen) updateFileQuery("");
        setFileSearchOpen(!fileSearchOpen);
      }
      function selectTab(tab) {
        setActiveTab(tab.key);
        if (tab.id) openFolder(tab.folderId);
        setFilesOpen(false);
      }
      function openDocument(item) {
        const open = tabs.find((tab) => tab.id === item.id);
        if (open) {
          selectTab(open);
          return;
        }
        void run(async () => {
          showDocument(await request(path + "/documents/" + item.id), "preview");
        });
      }
      function showDocument(result, mode) {
        const key = document2 && !document2.id ? document2.key : result.id;
        const tab = { ...result, key, mode };
        focusEditor.current = mode === "edit" ? result.id : null;
        setTabs((previous) => previous.some((item) => item.key === key) ? previous.map((item) => item.key === key ? tab : item) : [...previous, tab]);
        selectTab(tab);
      }
      function newTab() {
        const key = crypto.randomUUID();
        setTabs((previous) => [...previous, { key }]);
        setActiveTab(key);
      }
      function navigateTabs(event, index) {
        if (event.key === "Delete") {
          event.preventDefault();
          closeTab(tabs[index]);
          return;
        }
        const last = tabs.length - 1;
        const next = { ArrowLeft: index === 0 ? last : index - 1, ArrowRight: index === last ? 0 : index + 1, Home: 0, End: last }[event.key];
        if (!Number.isInteger(next)) return;
        event.preventDefault();
        tabList.current.querySelectorAll('[role="tab"]')[next].focus({ preventScroll: true });
        selectTab(tabs[next]);
      }
      function closeTabs(keys) {
        for (const tab of tabs) {
          if (tab.id && keys.includes(tab.key)) editorStates.current.delete(tab.id);
        }
        const remaining = tabs.filter((tab) => !keys.includes(tab.key));
        setTabs(remaining);
        if (keys.includes(activeTab)) {
          const next = remaining[Math.min(tabs.findIndex((tab) => tab.key === activeTab), remaining.length - 1)];
          setActiveTab(next?.key ?? null);
          if (next?.id) openFolder(next.folderId);
        }
      }
      function closeTab(tab) {
        void run(async () => {
          await flush(tab.id);
          closeTabs([tab.key]);
        });
      }
      function updateTab(key, fields) {
        setTabs((previous) => previous.map((tab) => tab.key === key ? { ...tab, ...fields } : tab));
      }
      function editorCache(id) {
        if (!editorStates.current.has(id)) editorStates.current.set(id, {});
        return editorStates.current.get(id);
      }
      function flush(id) {
        const entry = writes.current.get(id);
        if (!entry) return Promise.resolve();
        clearTimeout(entry.timer);
        if (!entry.saving) entry.saving = (async () => {
          while (entry.next !== void 0) {
            const text = entry.next;
            entry.next = void 0;
            try {
              await request(entry.path, "PUT", { ...entry.fields, text });
            } catch (error2) {
              entry.next ??= text;
              throw error2;
            }
          }
          writes.current.delete(id);
        })().finally(() => {
          entry.saving = null;
        });
        return entry.saving;
      }
      function writeMarkdown(text) {
        updateTab(document2.key, { text });
        const { id, title, folderId: folderId2 } = document2;
        const entry = writes.current.get(id) ?? { path: path + "/documents/" + id };
        entry.fields = { title, folderId: folderId2 };
        entry.next = text;
        writes.current.set(id, entry);
        clearTimeout(entry.timer);
        entry.timer = setTimeout(saveNotes, 450, id);
      }
      function saveNotes(id = undefined) {
        const ids = id ? [id] : [...writes.current.keys()];
        void Promise.all(ids.map(flush)).then(() => {
          if (!writes.current.size) setSaveError("");
        }, (error2) => setSaveError(error2.message));
      }
      function openFolder(id) {
        setFolderId(id);
        const ancestors = folderAncestors(id);
        if (ancestors.length) setExpanded((previous) => /* @__PURE__ */ new Set([...previous, ...ancestors.map((folder) => folder.id)]));
      }
      function newFile(targetFolder = folderId) {
        void run(async () => {
          const names = new Set(tree.documents.filter((item) => item.folderId === targetFolder).map((item) => item.title));
          let title = uiText("未命名", "Untitled");
          for (let index = 2; names.has(title); index++) title = uiText("未命名 ", "Untitled ") + index;
          showDocument(await request(path + "/documents", "POST", { title, text: "", folderId: targetFolder }), "edit");
          await refreshTree();
        });
      }
      function importFile(event) {
        const file = event.target.files?.[0];
        event.target.value = "";
        if (!file) return;
        void run(async () => {
          const params = new URLSearchParams({ name: file.name });
          if (folderId) params.set("folderId", folderId);
          const imported = await request(path + "/import?" + params, "POST", file);
          showDocument(imported, "preview");
          await refreshTree();
        });
      }
      function removeDialog(title, message, target, after) {
        setDialog({ kind: "delete", title, message, path: target, method: "DELETE", after });
      }
      function selectLibraryAction(action) {
        setLibraryActionsOpen(false);
        if (action === "edit") {
          setDialog({
            kind: "library",
            title: uiText("编辑知识库", "Edit knowledge base"),
            name: selected.name,
            description: selected.description,
            path,
            method: "PUT",
            after: refreshCatalog
          });
        } else if (action === "access") {
          void run(async () => {
            const accessPath = path + "/access";
            const { projects } = await request(accessPath);
            const { byId } = sessions.list.getSnapshot();
            const standalone = window.workPaiWorkspacePins?.getSnapshot().standaloneIds;
            const chats = new Map<string, { title?: string; blank?: boolean } | undefined>(workspaces.list.getSnapshot().items.filter((row) => standalone?.has(row.workspaceId)).map((row) => [row.workspaceId, byId[row.sessionIds[0]] as { title?: string; blank?: boolean } | undefined] as const));
            for (const project of projects) {
              if (!chats.has(project.id)) continue;
              const chat = chats.get(project.id);
              const title = chat?.title || (chat?.blank ? uiText("新会话", "New session") : project.name);
              project.name = uiText("临时会话 · {0}", "Temporary chat · {0}", title);
            }
            setDialog({ kind: "access", title: uiText("项目授权", "Project access"), projects, path: accessPath, method: "PUT" });
          });
        } else if (action === "delete") {
          removeDialog(
            uiText("删除知识库", "Delete knowledge base"),
            uiText("删除「{0}」及其中的所有文件夹和笔记？", "Delete “{0}” and all its folders and notes?", selected.name),
            path,
            async () => {
              switchLibrary(void 0);
              await refreshCatalog();
            }
          );
        }
      }
      function folderDialog(folder = null, parentId = folderId) {
        setDialog({
          title: folder ? uiText("重命名文件夹", "Rename folder") : uiText("新建文件夹", "New folder"),
          name: folder?.name,
          path: path + "/folders" + (folder ? "/" + folder.id : ""),
          method: folder ? "PUT" : "POST",
          payload: (name) => ({ name, parentId }),
          after: async (result) => {
            setExpanded((previous) => /* @__PURE__ */ new Set([...previous, result.parentId, result.id]));
            setFolderId(result.id);
            await refreshTree();
          }
        });
      }
      function removeFolder(folder) {
        removeDialog(
          uiText("删除文件夹", "Delete folder"),
          uiText("删除「{0}」及其中的所有子文件夹和资料？", "Delete “{0}” and all its subfolders and files?", folder.name),
          path + "/folders/" + folder.id,
          async () => {
            const library = await request(path);
            setDetail(library);
            closeTabs(tabs.filter((tab) => tab.id && !library.documents.some((item) => item.id === tab.id)).map((tab) => tab.key));
            if (!library.folders.some((item) => item.id === folderId)) setFolderId(null);
          }
        );
      }
      function editDocument(item, moving = false) {
        setDialog({
          kind: moving ? "move" : "rename",
          title: moving ? uiText("移动笔记", "Move note") : uiText("重命名笔记", "Rename note"),
          name: moving ? item.folderId ?? "" : item.title,
          maxLength: 160,
          folders: moving ? tree.folders.map((folder) => ({
            id: folder.id,
            label: folderAncestors(folder.id).reverse().map((ancestor) => ancestor.name).join(" / ")
          })) : void 0,
          async execute({ name }) {
            await flush(item.id);
            const target = path + "/documents/" + item.id;
            const current = tabs.find((tab) => tab.id === item.id) ?? await request(target);
            return request(target, "PUT", {
              text: current.text,
              title: moving ? current.title : name,
              folderId: moving ? name || null : current.folderId
            });
          },
          after: async (result) => {
            setTabs((previous) => previous.map((tab) => tab.id === result.id ? { ...tab, ...result } : tab));
            openFolder(result.folderId);
            await refreshTree();
          }
        });
      }
      function showFileMenu(event, kind, item) {
        event.preventDefault();
        if (locked || !tree) return;
        const anchor = event.currentTarget;
        const rect = anchor.getBoundingClientRect();
        const point = event.clientX || event.clientY ? { x: event.clientX, y: event.clientY } : { x: rect.left, y: rect.bottom };
        const reveal = window.officialDesktop?.openKnowledgeFolder ? [{ id: "reveal", label: uiText("在文件夹中打开", "Open in folder") }] : [];
        const items = kind === "document" ? [
          { id: "open", label: uiText("在标签页打开", "Open in tab") },
          ...reveal,
          { id: "rename", label: uiText("重命名", "Rename") },
          { id: "move", label: uiText("移动到文件夹", "Move to folder"), disabled: !tree.folders.length },
          { id: "divider", type: "separator" },
          { id: "delete", label: uiText("删除笔记", "Delete note"), danger: true }
        ] : [
          { id: "new-note", label: uiText("新建 Markdown", "New Markdown file") },
          { id: "new-folder", label: kind === "root" ? uiText("新建文件夹", "New folder") : uiText("新建子文件夹", "New subfolder") },
          ...reveal,
          ...kind === "folder" ? [
            { id: "rename", label: uiText("重命名", "Rename") },
            { id: "divider", type: "separator" },
            { id: "delete", label: uiText("删除文件夹", "Delete folder"), danger: true }
          ] : []
        ];
        setFileMenu({ anchor, point, items, kind, item });
      }
      function selectFileAction(id) {
        const { kind, item } = fileMenu;
        setFileMenu(null);
        switch (id) {
          case "open":
            openDocument(item);
            break;
          case "reveal":
            void run(async () => {
              await Promise.all([...writes.current.keys()].map(flush));
              await window.officialDesktop.openKnowledgeFolder(selected.id, kind, item?.id ?? null);
            });
            break;
          case "new-note":
            newFile(item?.id ?? null);
            break;
          case "new-folder":
            folderDialog(null, item?.id ?? null);
            break;
          case "rename":
            if (kind === "folder") folderDialog(item, item.parentId);
            else editDocument(item);
            break;
          case "move":
            editDocument(item, true);
            break;
          case "delete":
            if (kind === "folder") removeFolder(item);
            else removeDialog(uiText("删除笔记", "Delete note"), uiText("删除「{0}」？", "Delete “{0}”?", item.title), path + "/documents/" + item.id, async () => {
              closeTabs(tabs.filter((tab) => tab.id === item.id).map((tab) => tab.key));
              await refreshTree();
            });
            break;
        }
      }
      async function saveDialog(input) {
        const current = dialog;
        if (current.kind === "delete" || current.path === "/knowledge") await Promise.all([...writes.current.keys()].map(flush));
        const result = current.execute ? await current.execute(input) : await request(current.path, current.method, current.kind === "delete" ? void 0 : input);
        setDialog(null);
        if (current.after) void run(() => current.after(result));
      }
      function iconAction(label, Icon, onClick, options = {}) {
        return h("button", { type: "button", title: label, "aria-label": label, onClick, ...options }, h(Icon, { size: 17 }));
      }
      return h(
        "section",
        { className: "workpai-knowledge", "aria-label": uiText("知识库", "Knowledge base") },
        h(
          "div",
          {
            ref: layout,
            className: "workpai-knowledge-layout",
            "data-outline": outlineOpen,
            "data-files": filesOpen,
            style: { "--knowledge-files-width": `${filesWidth}px`, "--knowledge-outline-width": `${outlineWidth}px` }
          },
          h(
            "aside",
            { id: "workpai-knowledge-files", className: "workpai-knowledge-files", "aria-label": uiText("文件和文件夹", "Files and folders") },
            h(
              "header",
              { className: "workpai-knowledge-toolbar workpai-knowledge-file-tools" },
              selected && iconAction(uiText("新建 Markdown", "New Markdown file"), IconEditOutlineRegular, () => newFile(), { disabled: locked || !tree }),
              selected && iconAction(uiText("新建文件夹", "New folder"), IconFolderOpenOutlineRegular, () => folderDialog(), { disabled: locked || !tree }),
              selected && iconAction(uiText("导入 Markdown", "Import Markdown"), IconUploadOutlineRegular, () => upload.current?.click(), { disabled: locked || !tree }),
              selected && iconAction(uiText("搜索文件", "Search files"), IconSearchOutlineRegular, toggleFileSearch, {
                ref: fileSearchButton,
                disabled: locked || !tree,
                "aria-expanded": fileSearchOpen
              }),
              selected && h(Menu, {
                listClassName: "workpai-glass-menu",
                className: "workpai-knowledge-file-sort",
                open: fileSortOpen && !locked,
                portal: true,
                autoFocus: true,
                align: "end",
                dense: true,
                items: knowledgeSortOptions,
                selectedId: fileSort,
                onClose: () => setFileSortOpen(false),
                onSelect(id) {
                  setFileSort(id);
                  setFileSortOpen(false);
                },
                anchor: iconAction(uiText("排序", "Sort"), IconFlatListOutlineRegular, () => setFileSortOpen((open) => !open), {
                  disabled: locked || !tree,
                  "aria-haspopup": "menu",
                  "aria-expanded": fileSortOpen && !locked
                })
              }),
              selected && iconAction(
                allExpanded ? uiText("全部收起", "Collapse all") : uiText("全部展开", "Expand all"),
                allExpanded ? IconChevronUpOutlineRegular : IconChevronDownOutlineRegular,
                () => setOpenFolders(new Set(allExpanded ? [] : visibleFolderIds)),
                { disabled: locked || !visibleFolderIds.length }
              ),
              h("input", { type: "file", ref: upload, hidden: true, accept: ".md,.markdown", onChange: importFile })
            ),
            fileSearchOpen && h(
              "div",
              { className: "workpai-knowledge-file-search" },
              h("input", {
                ref: fileSearch,
                type: "search",
                "aria-label": uiText("搜索笔记或文件夹", "Search notes or folders"),
                placeholder: uiText("搜索笔记或文件夹", "Search notes or folders"),
                value: fileQuery,
                onChange: (event) => updateFileQuery(event.target.value),
                onKeyDown(event) {
                  if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
                  event.preventDefault();
                  event.stopPropagation();
                  toggleFileSearch();
                  fileSearchButton.current?.focus();
                }
              })
            ),
            h(
              "div",
              {
                className: "workpai-knowledge-file-scroll",
                role: "group",
                "aria-label": uiText("知识库文件列表", "Knowledge base files"),
                tabIndex: tree ? 0 : void 0,
                onClick(event) {
                  if (!locked && !event.target.closest(".workpai-knowledge-tree-row")) setFolderId(null);
                },
                onContextMenu(event) {
                  if (!event.defaultPrevented) showFileMenu(event, "root", null);
                }
              },
              searchTerm && visibleTree && !visibleTree.folders.length && !visibleTree.documents.length ? h("p", { className: "workpai-knowledge-file-search-empty workpai-worker-muted", role: "status" }, uiText("没有匹配的笔记或文件夹。", "No matching notes or folders.")) : visibleTree && h(KnowledgeFileTree, {
                detail: visibleTree,
                documentId: document2?.id,
                noteAncestors,
                expanded: openFolders,
                sort: fileSort,
                disabled: locked,
                onFolder(id, open) {
                  setFolderId(id);
                  setOpenFolders((previous) => {
                    const next = new Set(previous ?? visibleFolderIds);
                    if (open) next.delete(id);
                    else next.add(id);
                    return next;
                  });
                },
                onDocument: openDocument,
                onMenu: showFileMenu
              })
            ),
            h(
              "footer",
              { className: "workpai-knowledge-toolbar" },
              h(Menu, {
                listClassName: "workpai-glass-menu",
                className: "workpai-knowledge-switcher",
                open: libraryMenuOpen && !locked,
                portal: true,
                autoFocus: true,
                side: "top",
                dense: true,
                items: catalog?.map((library) => ({ id: library.id, label: h("span", { title: library.name }, library.name) })),
                selectedId: selected?.id,
                footer: [{ id: "new-library", label: uiText("新建知识库", "New knowledge base"), icon: h(IconPlusOutlineRegular, { "aria-hidden": true }) }],
                onClose: () => setLibraryMenuOpen(false),
                onSelect(id) {
                  setLibraryMenuOpen(false);
                  if (id === "new-library") {
                    setDialog({
                      kind: "library",
                      title: uiText("新建知识库", "New knowledge base"),
                      path: "/knowledge",
                      method: "POST",
                      after: async (result) => {
                        switchLibrary(result.id);
                        await refreshCatalog();
                      }
                    });
                  } else if (id !== selected?.id) {
                    void run(async () => {
                      await Promise.all([...writes.current.keys()].map(flush));
                      switchLibrary(id);
                    });
                  }
                },
                anchor: h(
                  "button",
                  {
                    type: "button",
                    className: "workpai-knowledge-switcher-button",
                    disabled: locked || !catalog,
                    "aria-label": uiText("切换知识库", "Switch knowledge base"),
                    "aria-haspopup": "menu",
                    "aria-expanded": libraryMenuOpen && !locked,
                    title: selected?.name ?? uiText("切换知识库", "Switch knowledge base"),
                    onClick: () => setLibraryMenuOpen((open) => !open)
                  },
                  h(IconChevronsUpDownOutlineRegular, { size: 16, "aria-hidden": true }),
                  h("span", null, selected?.name ?? uiText("切换知识库", "Switch knowledge base"))
                )
              }),
              selected && h(Menu, {
                listClassName: "workpai-glass-menu",
                open: libraryActionsOpen && !locked,
                portal: true,
                autoFocus: true,
                side: "top",
                align: "end",
                dense: true,
                items: [
                  { id: "edit", label: uiText("编辑知识库", "Edit knowledge base"), icon: h(IconEditOutlineRegular) },
                  { id: "access", label: uiText("项目授权", "Project access"), icon: h(IconFolderOpenOutlineRegular) },
                  { id: "delete", label: uiText("删除知识库", "Delete knowledge base"), icon: h(IconTrashOutlineRegular), danger: true }
                ],
                onClose: () => setLibraryActionsOpen(false),
                onSelect: selectLibraryAction,
                anchor: iconAction(uiText("知识库操作", "Knowledge base actions"), IconEllipsisOutlineRegular, () => setLibraryActionsOpen((open) => !open), {
                  disabled: locked,
                  "aria-haspopup": "menu",
                  "aria-expanded": libraryActionsOpen && !locked
                })
              })
            )
          ),
          splitFiles && h(ResizableDivider, {
            side: "left",
            width: filesWidth,
            min: minFiles,
            label: uiText("调整文件栏宽度", "Resize file pane"),
            controls: "workpai-knowledge-files",
            max: sideSpace - (splitOutline ? outlineWidth : 0),
            onResize: setPreferredFilesWidth
          }),
          h(
            "section",
            { className: "workpai-knowledge-workspace", "aria-label": uiText("Markdown 文档", "Markdown document") },
            h(
              "header",
              { className: "workpai-knowledge-toolbar workpai-knowledge-tabs-bar" },
              iconAction(filesOpen ? uiText("收起文件栏", "Collapse file pane") : uiText("展开文件栏", "Expand file pane"), IconPanelLeftOutlineRegular, () => setFilesOpen(!filesOpen), {
                className: "workpai-knowledge-files-toggle",
                "aria-expanded": filesOpen
              }),
              h(
                "div",
                { ref: tabList, className: "workpai-knowledge-tabs", role: "tablist", "aria-label": uiText("笔记标签页", "Note tabs") },
                tabs.map((tab, index) => h(
                  "div",
                  { key: tab.key, className: "workpai-knowledge-tab", "data-active": tab.key === activeTab },
                  h("button", {
                    type: "button",
                    role: "tab",
                    id: "knowledge-tab-" + tab.key,
                    "aria-controls": tab.key === activeTab ? "knowledge-note" : void 0,
                    title: tab.title ?? uiText("新标签页", "New tab"),
                    "aria-selected": tab.key === activeTab,
                    tabIndex: tab.key === activeTab ? 0 : -1,
                    disabled: locked,
                    onClick: () => selectTab(tab),
                    onKeyDown: (event) => navigateTabs(event, index)
                  }, h("span", null, tab.title ?? uiText("新标签页", "New tab"))),
                  iconAction(uiText("关闭 ", "Close ") + (tab.title ?? uiText("新标签页", "New tab")), IconCloseOutlineRegular, () => closeTab(tab), { disabled: locked, tabIndex: -1 })
                ))
              ),
              iconAction(uiText("新建标签页", "New tab"), IconPlusOutlineRegular, newTab, { disabled: locked || !tree }),
              h("div", { className: "workpai-knowledge-tabs-spacer" }),
              iconAction(outlineOpen ? uiText("收起目录", "Collapse outline") : uiText("展开目录", "Expand outline"), IconFlatListOutlineRegular, () => setOutlinePreference(!outlineOpen), {
                "aria-expanded": outlineOpen,
                "aria-controls": "workpai-knowledge-outline"
              })
            ),
            h(ErrorMessage, null, error),
            saveError && h(
              "div",
              { className: "workpai-knowledge-save-error", role: "alert" },
              h("span", null, uiText("笔记未保存。", "Note not saved.") + saveError),
              h("button", { type: "button", onClick: () => saveNotes() }, uiText("重试保存", "Retry save"))
            ),
            !catalog && !error && h("p", { className: "workpai-knowledge-empty", role: "status" }, uiText("正在载入知识库…", "Loading knowledge base…")),
            !catalog && error && h("button", { type: "button", onClick: () => void run(refreshCatalog) }, uiText("重试", "Retry")),
            catalog && h(
              "div",
              {
                key: document2?.key,
                id: document2 ? "knowledge-note" : void 0,
                role: document2 ? "tabpanel" : void 0,
                "aria-labelledby": document2 ? "knowledge-tab-" + document2.key : void 0,
                className: "workpai-knowledge-note"
              },
              document2?.id ? h(
                Fragment,
                null,
                h(
                  "header",
                  { className: "workpai-knowledge-toolbar workpai-knowledge-note-tools" },
                  editing && iconAction(
                    document2.sourceMode ? uiText("实时预览", "Live preview") : uiText("Markdown 源码", "Markdown source"),
                    IconCodeOutlineRegular,
                    () => updateTab(document2.key, { sourceMode: !document2.sourceMode }),
                    {
                      disabled: locked,
                      "aria-pressed": Boolean(document2.sourceMode)
                    }
                  ),
                  iconAction(
                    editing ? uiText("预览 Markdown", "Preview Markdown") : uiText("编辑 Markdown", "Edit Markdown"),
                    editing ? IconEyeOutlineRegular : IconEditOutlineRegular,
                    () => {
                      if (editing) saveNotes(document2.id);
                      focusEditor.current = editing ? null : document2.id;
                      updateTab(document2.key, { mode: editing ? "preview" : "edit" });
                    },
                    { disabled: locked }
                  )
                ),
                h(
                  "div",
                  { className: "workpai-knowledge-paper", "data-editing": editing },
                  h("h1", null, h("button", { type: "button", disabled: locked, title: uiText("重命名笔记", "Rename note"), onClick: () => editDocument(document2) }, document2.title)),
                  editing ? h(KnowledgeEditor, {
                    text: document2.text,
                    cached: editorCache(document2.id),
                    source: Boolean(document2.sourceMode),
                    readOnly: locked,
                    onChange: writeMarkdown,
                    onSave: () => saveNotes(document2.id),
                    requestFocus() {
                      if (focusEditor.current !== document2.id) return false;
                      focusEditor.current = null;
                      return true;
                    }
                  }) : h(
                    "article",
                    { ref: preview, className: "workpai-knowledge-preview" },
                    document2.text && h(MarkdownText, { text: document2.text, labels: markdownLabels, omitHtml: true })
                  )
                )
              ) : h(
                "div",
                { className: "workpai-knowledge-empty workpai-worker-muted" },
                h(KnowledgeBookIcon, { size: 36 }),
                selected ? h(
                  Fragment,
                  null,
                  h("p", null, uiText("从左侧打开笔记", "Open a note on the left")),
                  h("button", { type: "button", disabled: locked || !tree, onClick: () => newFile() }, uiText("新建笔记", "New note"))
                ) : h("p", null, uiText("从左下角新建知识库", "Create a knowledge base at the bottom left"))
              )
            )
          ),
          splitOutline && h(ResizableDivider, {
            side: "right",
            width: outlineWidth,
            min: minOutline,
            label: uiText("调整目录栏宽度", "Resize outline"),
            controls: "workpai-knowledge-outline",
            max: sideSpace - filesWidth,
            onResize: setPreferredOutlineWidth
          }),
          outlineOpen && h(
            "aside",
            { id: "workpai-knowledge-outline", className: "workpai-knowledge-outline", "aria-label": uiText("文档目录", "Document outline") },
            h("header", { className: "workpai-knowledge-toolbar" }, h("h2", null, uiText("目录", "Outline"))),
            headings.length ? h("nav", { "aria-label": uiText("章节", "Sections") }, headings.map(({ element, level, label }, index) => h("button", {
              type: "button",
              key: index,
              style: { paddingInlineStart: 8 + (level - 1) * 10 },
              onClick() {
                if (compact) setOutlinePreference(false);
                element.scrollIntoView({ block: "start" });
                element.tabIndex = -1;
                element.focus({ preventScroll: true });
              }
            }, label || uiText("未命名章节", "Untitled section")))) : h("p", { className: "workpai-worker-muted" }, editing ? uiText("切换到预览可跳转章节。", "Switch to preview to jump to a section.") : document2?.id ? uiText("这篇笔记暂无章节。", "This note has no sections.") : uiText("打开笔记后显示章节。", "Open a note to see its sections."))
          )
        ),
        fileMenu && h(Menu, {
          listClassName: "workpai-glass-menu",
          open: true,
          contextual: true,
          portal: true,
          autoFocus: true,
          anchor: null,
          anchorPoint: fileMenu.point,
          returnFocus: () => fileMenu.anchor,
          items: fileMenu.items,
          onSelect: selectFileAction,
          onClose: () => setFileMenu(null)
        }),
        dialog && h(KnowledgeDialog, { key: dialog.title, action: dialog, onSave: saveDialog, onClose: () => setDialog(null) })
      );
    }
    function wrapSlotEntries(slots, name, wrap) {
      const wrappers = /* @__PURE__ */ new Map<{ component: React.ElementType; options: { key?: string } }, { original: React.ElementType; wrapper: React.ElementType }>();
      function restore(entry, { original, wrapper }) {
        if (entry.component === wrapper) entry.component = original;
        wrappers.delete(entry);
      }
      function update2() {
        const entries = new Set<{ component: React.ElementType; options: { key?: string } }>(slots.entriesOfSlot(name));
        for (const [entry, replacement] of wrappers) {
          if (!entries.has(entry)) restore(entry, replacement);
        }
        for (const entry of entries) {
          if (wrappers.has(entry) || !Object.getOwnPropertyDescriptor(entry, "component")?.writable) continue;
          const original = entry.component;
          const wrapper = wrap(entry.options, original, entry);
          if (!wrapper) continue;
          entry.component = wrapper;
          wrappers.set(entry, { original, wrapper });
        }
      }
      const unsubscribe = slots.subscribe(name, update2);
      update2();
      return () => {
        unsubscribe();
        for (const [entry, replacement] of wrappers) restore(entry, replacement);
      };
    }
    function installWorkerCompactionTimer(slots) {
      return wrapSlotEntries(slots, "conversation.chat.node", (options, original) => {
        if (options.key !== "manual-compaction") return;
        function RunningCompaction({ command, ...props }) {
          const [now, setNow] = useState(Date.now);
          useEffect(() => {
            const timer = window.setInterval(() => setNow(Date.now()), 1e3);
            return () => window.clearInterval(timer);
          }, []);
          const seconds = Math.max(0, Math.floor((now - command.time) / 1e3));
          const t = (key, params) => key === "message.compaction.running" ? `${props.t(key, params)} ${duration(seconds)}` : props.t(key, params);
          return h(original, { ...props, t });
        }
        return function WorkerCompaction(props) {
          const worker = useContext(WorkerControlsContext);
          const { command } = props.node.data;
          return worker && command.outcome === null ? h(RunningCompaction, { ...props, command, key: command.commandId }) : h(original, props);
        };
      });
    }
    function installWorkerSessionStatistics(slots) {
      const emptyPerformance = { llmMs: 0, toolMs: 0, ttftMs: 0, ttftSteps: 0, decodeMs: 0, decodeTokens: 0 };
      return wrapSlotEntries(slots, "conversation.composer.dock", (options, original) => {
        if (options.id !== "activity") return;
        function WorkerActivityPill({ useProjection, ...props }) {
          const performance = useProjection("workPaiWorkerPerformance") ?? emptyPerformance;
          function useWorkerProjection(key) {
            const projected = useProjection(key);
            return key === "sessionStats" && projected ? { ...projected, ...performance } : projected;
          }
          return h(original, { ...props, useProjection: useWorkerProjection });
        }
        return function SessionActivityPill(props) {
          const worker = useContext(WorkerControlsContext);
          return h(worker ? WorkerActivityPill : original, props);
        };
      });
    }
    function isWorkerCompaction(node) {
      return node?.kind === "compaction" && node.id?.startsWith("workpai-auto-compact:") && node.data.kind === "compaction-progress";
    }
    // Keep progress visible outside collapsed tool groups, but let the turn's
    // process disclosure fold it with the surrounding steps after completion.
    function installWorkerCompactionGrouping(events) {
      let restore: () => void;
      function update() {
        restore?.();
        const definition = events.entries().find(entry => entry.kind === "compaction" && entry.target === "chat");
        if (!definition || !Object.getOwnPropertyDescriptor(definition, "buildViewNode")?.writable) return;
        const original = definition.buildViewNode;
        function build(context) {
          const node = original.call(definition, context);
          return isWorkerCompaction(node) ? { ...node, groupTree: "process" } : node;
        }
        definition.buildViewNode = build;
        restore = () => {
          if (definition.buildViewNode === build) definition.buildViewNode = original;
        };
      }
      const unsubscribe = events.subscribe(update);
      update();
      return () => { unsubscribe(); restore?.(); };
    }
    function automaticCompactionLabel(running: boolean) {
      return running ? uiText("正在压缩上下文", "Compacting context") : uiText("上下文已自动压缩", "Context automatically compacted");
    }
    function AutomaticCompaction({ running }) {
      useUiLocale();
      return h("div", { className: "workpai-auto-compaction", role: "status" },
        h("svg", { width: 16, height: 16, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor",
          strokeWidth: 1.4, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true },
          h("path", { d: "M4 2H2v12h2 M12 2h2v12h-2 M5.5 5h5 M5.5 8h5 M5.5 11h3" })),
        h("span", { className: running ? "workpai-processing-label" : void 0 }, automaticCompactionLabel(running)));
    }
    function installAssistantInspection(ctx) {
      const { slots } = ctx;
      const composer = wrapSlotEntries(slots, "conversation.composer.bar", (_options, original) => {
        return function AssistantComposer(props) {
          const taskChat = useContext(TaskReferenceContext);
          if (taskChat) return h(original, {
            ...props,
            placeholder: uiText("查询项目对话和任务进度", "Search project chats and task progress"),
            addFiles: void 0,
            toggleCommandMenu: void 0,
            singleSubmitAction: true,
            renderSlot: (name, ...args) => taskChatInputSlots.has(name) ? null : props.renderSlot(name, ...args)
          });
          return h(original, props);
        };
      });
      const queuePreview = wrapSlotEntries(slots, "conversation.input.dock", (options, original) => {
        if (options.id !== "queue") return;
        return function WorkerQueue(props) {
          const project = useContext(DirectProjectContext);
          if (!project && !isClaudeSession(props.sessionId)) return h(original, props);
          return h(original, {
            ...props,
            renderFactorySlot(name, owner, options) {
              return props.renderFactorySlot(name, name === "conversation.user.text" ? pendingSkillText(owner) : owner, options);
            }
          });
        };
      });
      const messageActions = wrapSlotEntries(slots, "conversation.chat.node", (options, original) => {
        if (options.key === "compaction") return function WorkerCompaction(props) {
          const { data } = props.node;
          if (!isClaudeSession(props.sessionId) || !isWorkerCompaction(props.node)
            || !(data.status === "running" || data.status === "ended" && data.error === void 0)) return h(original, props);
          return h(AutomaticCompaction, { running: data.status === "running" });
        };
        if (options.key === "user" || options.key === "steering") {
          return (props) => h(original, { ...props, node: withWorkerMessageTime2(props.node) });
        }
        if (options.key === "assistant-step") {
          let MarinaReply2 = function(props) {
            const { node } = props;
            const images = props.useChat((snapshot) => marinaReplyImages2(snapshot, node.data));
            if (!images?.length) return h(original, props);
            const blocks = [...node.data.blocks];
            for (const attachment of images) {
              if (!attachment?.attachmentId || blocks.some((block) => block.kind === "image" && block.attachment.attachmentId === attachment.attachmentId)) continue;
              blocks.push({ kind: "image", attachment });
            }
            return h(original, { ...props, node: { ...node, data: { ...node.data, blocks } } });
          };
          var MarinaReply = MarinaReply2;
          return (props) => h(isGlobalChat(props.sessionId) && props.groupPart !== "reasoning" ? MarinaReply2 : original, props);
        }
        if (options.key !== "turn-tail") return;
        return function AssistantMessageActions(props) {
          const taskChat = useContext(TaskReferenceContext);
          const project = useContext(DirectProjectContext);
          const branching = useRef(false);
          const messageId = props.node.data.closing?.finalNode.messageId;
          const canBranch = Boolean(project && !project.archived && messageId && window.workPaiCreateChatBranch);
          function useMessageAccess(method) {
            const allowed = props.useAccess(method);
            if (method === "session/fork") return !taskChat && canBranch;
            if (project && ["session/prompt", "session/retry"].includes(method)) return false;
            return allowed;
          }
          async function forkAtReply() {
            if (branching.current) return;
            branching.current = true;
            try {
              await window.workPaiCreateChatBranch(project.sessionId, messageId);
            } catch (error) {
              ctx.get("contextMenus")?.notify(error.message || uiText("无法创建聊天分支。", "Could not branch this chat."));
            } finally {
              branching.current = false;
            }
          }
          return h(original, {
            ...props,
            node: taskChat ? props.node : withWorkerMessageTime2(props.node),
            useAccess: taskChat || project ? useMessageAccess : props.useAccess,
            forkAt: canBranch ? forkAtReply : props.forkAt
          });
        };
      });
      const trajectory = wrapSlotEntries(slots, "conversation.view", (options, original) => {
        if (options.id !== "trajectory") return;
        function WorkerTrajectory(props) {
          const projected = props.useTrajectory((value) => value);
          const records = props.useProjection("workPaiWorkerTrajectoryTiming");
          const snapshot = useMemo(() => {
            function timedRequest(request) {
              const timing = records?.[request.purpose === "compaction" ? request.startSeq : request.resultSeq];
              if (!timing || request.purpose === "assistant" && !timing.finishedAt) return request;
              return {
                ...request,
                startedAt: timing.startedAt,
                completedAt: request.completedAt === null ? null : timing.finishedAt ?? request.completedAt
              };
            }
            function timedTool(call) {
              const timing = call.meta?.workPaiTiming;
              return {
                ...call,
                ...timing && { time: timing.finishedAt, callTime: timing.startedAt },
                subCalls: call.subCalls.map(timedTool)
              };
            }
            return {
              ...projected,
              eventNodes: projected.eventNodes.map((node) => {
                if (node.kind === "tool-result") return timedTool(node);
                if (node.kind === "compaction" && node.request) return { ...node, request: timedRequest(node.request) };
                const timing = records?.[node.seq];
                if (node.kind !== "assistant" || !timing?.finishedAt) return node;
                return { ...node, time: timing.finishedAt, timing: {
                  stepStartTime: timing.startedAt,
                  firstTokenTime: timing.firstOutputAt ?? null,
                  completedTime: timing.finishedAt
                } };
              }),
              requests: projected.requests.map(timedRequest)
            };
          }, [projected, records]);
          return h(original, { ...props, useTrajectory: (select) => select(snapshot), watchToolResult: void 0 });
        }
        return function ProjectTrajectory(props) {
          return useContext(DirectProjectContext) || isClaudeSession(props.sessionId) ? h(WorkerTrajectory, {
            ...props,
            t: (key, params) => {
              if (key === "toolbar.aria") return uiText("项目会话轨迹", "Project chat trace");
              if (key === "layout.compacting" || key === "layout.compacted") return automaticCompactionLabel(key === "layout.compacting");
              return props.t(key, params);
            }
          }) : h(original, props);
        };
      });
      return () => {
        trajectory();
        messageActions();
        queuePreview();
        composer();
      };
    }
    function foldableSteeredRows(rows) {
      const { nodeStore, nodeKey, useChatNodeProcess } = rows[0].props;
      const answerStep = nodeStore.get(nodeKey)?.data?.answerStep;
      if (answerStep == null || !useChatNodeProcess) return rows;
      let hasAnswer = false;
      let hasSteps = false;
      let hasEarlierReply = false;
      for (const row of rows.slice(1)) {
        const node = nodeStore.get(row.props.nodeKey);
        if (node?.kind !== "assistant-step" || row.props.groupPart === "reasoning") hasSteps = true;
        else if (node.data.step === answerStep) hasAnswer = true;
        else hasEarlierReply = true;
      }
      if (!hasAnswer) return rows;
      function useBubbleProcess(key, select) {
        const process = useChatNodeProcess(key);
        const local = process?.hasInterleavedInput ? {
          ...process,
          hasInterleavedInput: false,
          hasExternalProcess: hasSteps || hasEarlierReply,
          hasNonReplyProcess: hasSteps
        } : process;
        return select ? select(local) : local;
      }
      return rows.map((row) => cloneElement(row, { useChatNodeProcess: useBubbleProcess }));
    }
    function showFailedSteps(row) {
      const { groupKey, usePresentation }: { groupKey?: string; usePresentation?: UsePresentation } = row.props;
      if (groupKey === void 0 || !usePresentation) return row;
      // The failed turn stays open in DSH, but its individual step groups normally collapse.
      const useVisibleSteps: UsePresentation = (select, equal) =>
        usePresentation(policy => select({ ...policy, stepGrouping: "none" }), equal);
      return cloneElement(row, { usePresentation: useVisibleSteps });
    }
    function groupRouterTurnRows(rows, directProject = false, renderReplyActions) {
      const entries = [];
      const tasksByTurn = /* @__PURE__ */ new Map();
      const lastBubble = /* @__PURE__ */ new Map();
      let group;
      let openWorker;
      for (const row of rows) {
        if (row.key === "running") {
          if (openWorker) openWorker.members.push(row);
          else entries.push(row.props.holding ? { row } : { members: [row] });
          continue;
        }
        const { nodeKey, groupKey, nodeStore } = row.props;
        const node = nodeKey === void 0 ? void 0 : nodeStore.get(nodeKey);
        const rowTurn = node?.location.turn;
        if (node?.kind === taskNodeKind && node.data.projectWorker && Number.isSafeInteger(node.data.turn)) {
          const taskTurn = node.data.turn;
          const tasks = tasksByTurn.get(taskTurn) ?? [];
          tasks.push(row);
          tasksByTurn.set(taskTurn, tasks);
          entries.push({ row, taskTurn });
          continue;
        }
        const previous = directProject && rowTurn && lastBubble.get(rowTurn.turn);
        const continuation = previous && (node.kind === "steering" || node.kind === "user");
        if (continuation || rowTurn && node.kind === "turn-process") {
          if (continuation) entries.push({ row });
          group = {
            turn: rowTurn.turn,
            members: [],
            steered: continuation,
            control: continuation ? previous.control : row,
            key: continuation ? `after:${row.key}` : row.key,
            completed: rowTurn.status === "closed" && rowTurn.end?.data.reason.kind === "completed",
            failed: directProject && rowTurn.status === "closed" && rowTurn.end?.data.reason.kind === "error"
          };
          lastBubble.set(group.turn, group);
          if (rowTurn.status === "open") openWorker = group;
          entries.push(group);
        } else if (group && (groupKey !== void 0 || rowTurn?.turn === group.turn && node?.groupTree !== "exchange"
          && node?.groupTree !== "input" && node?.groupTree !== "turn")) {
          group.members.push(row);
        } else {
          group = void 0;
          entries.push({ row });
        }
      }
      return entries.flatMap((entry) => {
        if (entry.row) return lastBubble.has(entry.taskTurn) ? [] : [entry.row];
        const turn = lastBubble.get(entry.turn) === entry ? entry.turn : void 0;
        const members = turn === void 0 ? entry.members : [entry.control, ...entry.members];
        if (!members.length) return [];
        return [h(
          "div",
          {
            key: entry.key ?? members[0].key,
            "data-chat-turn": turn,
            "data-workpai-worker-turn": directProject || void 0,
            "data-workpai-turn-completed": entry.completed || void 0,
            "data-workpai-turn-failed": entry.failed || void 0,
            className: "workpai-router-turn"
          },
          h(
            "div",
            { className: "workpai-router-bubble", "data-workpai-steered": entry.steered || void 0 },
            entry.failed ? members.map(showFailedSteps) :
              turn !== void 0 && entry.steered && entry.completed ? foldableSteeredRows(members) : members
          ),
          directProject && tasksByTurn.get(turn),
          turn !== void 0 && renderReplyActions?.(turn)
        )];
      });
    }
    const processingOrbitOrder = [0, 1, 2, 5, 8, 7, 6, 3];
    const processingCellDelays = Array.from({ length: 9 }, (_, index) => {
      const step = processingOrbitOrder.indexOf(index);
      return step < 0 ? void 0 : `${step * 150}ms`;
    });
    function modelRetryLabel(reason) {
      switch (reason) {
        case "headers-timeout":
          return uiText("等待响应超时，正在重试", "Response timed out. Retrying");
        case "idle-timeout":
          return uiText("模型长时间无输出，正在重试", "Model stopped responding. Retrying");
        case "connection-failed":
          return uiText("连接失败，正在重试", "Connection failed. Retrying");
        case "stream-interrupted":
          return uiText("回复中断，正在重试", "Response interrupted. Retrying");
        case "output-limit":
          return uiText("达到输出上限，正在续写", "Output limit reached. Continuing");
        default:
          return uiText("正在自动重试", "Retrying automatically");
      }
    }
    const modelFailureEnglish = {
      MODEL_HEADERS_TIMEOUT: "Timed out waiting for the model service to respond. Try again later or switch models.",
      MODEL_IDLE_TIMEOUT: "The model stopped sending new content and the connection timed out. Select Resume to continue.",
      MODEL_CONNECTION_FAILED: "Could not connect to the model service. Check your network and the model endpoint, then try again.",
      MODEL_STREAM_INTERRUPTED: "The model response was interrupted or invalid. Check your connection and resume.",
      MAX_OUTPUT_TOKENS: "The model reached its output limit. Resume or split the task into smaller steps."
    };
    function modelFailureText(code, message) {
      return Object.hasOwn(modelFailureEnglish, code) ? uiText(message, modelFailureEnglish[code]) : message;
    }
    function healthLabel(code) {
      switch (code) {
        case "background":
          return uiText("后台任务运行中", "Background task running");
        case "repeat":
          return uiText("同一操作连续失败，可尝试调整做法", "Repeated failures. Consider a different approach");
        case "model":
          return uiText("模型长时间没有新输出", "No recent model output");
        case "tool":
          return uiText("工具长时间没有报告新进展", "No recent tool progress");
        case "child":
          return uiText("请查看子任务进度", "Check subagent progress");
        case "compacting":
          return uiText("压缩长时间没有新进展", "No recent compaction progress");
        default:
          return uiText("长时间没有新进展，请检查会话", "No recent progress. Check this chat");
      }
    }
    function ProcessingTail({ useChatNode, compactionKey, ...props }) {
      // Only the keyed node changes when a compaction finishes. Reactivate
      // the run clock immediately, even before a new chat row is inserted.
      const compacting = useChatNode(compactionKey ?? "", node => node?.data.status === "running");
      if (compacting && !props.waitingForWrite && !props.modelRetry && !props.health) return null;
      return h(ProcessingStatus, props);
    }
    function ProcessingStatus({ startTime, paused, holding, waitingForWrite, modelRetry, health }) {
      useUiLocale();
      const [now, setNow] = useState(Date.now);
      const mountedAt = useRef(now);
      useEffect(() => {
        if (paused || holding) return;
        setNow(Date.now());
        const timer = window.setInterval(() => {
          if (!document.hidden) setNow(Date.now());
        }, 100);
        return () => window.clearInterval(timer);
      }, [startTime, paused, holding]);
      const seconds = Math.floor(Math.max(0, now - (startTime ?? mountedAt.current)) / 100) / 10;
      const minutes = Math.floor(seconds / 60);
      const elapsed = minutes ? `${minutes}m ${(seconds % 60).toFixed(1)}s` : `${seconds.toFixed(1)}s`;
      return h(
        "div",
        {
          className: "workpai-processing",
          "data-chat-running": "",
          "data-holding": holding ? "" : void 0,
          "data-paused": paused ? "" : void 0,
          "aria-hidden": holding || void 0
        },
        h(
          "span",
          { className: "workpai-processing-grid", "aria-hidden": true },
          processingCellDelays.map((animationDelay, index) => h("span", { key: index, style: { animationDelay } }))
        ),
        h(
          "span",
          { className: "workpai-processing-label", role: holding ? void 0 : "status" },
          waitingForWrite ? uiText("等待工作区写入", "Waiting for workspace write access") : modelRetry ? modelRetryLabel(modelRetry) : health ? healthLabel(health) : "Processing"
        ),
        h("span", { className: "workpai-processing-elapsed" }, elapsed)
      );
    }
    function installChatFlow(slots) {
      const acknowledged = /* @__PURE__ */ new Map();
      return wrapSlotEntries(slots, "conversation.chat.flow", (_options, original) => {
        const useNativeRows = original?.type;
        if (typeof useNativeRows !== "function") return;
        return function ChatFlow(props) {
          const mainSession = useContext(MainChatSessionContext);
          const project = useContext(DirectProjectContext);
          const waitingForWrite = props.useProjection("workPaiWorkspaceWriteWait");
          const modelRetry = props.useProjection("workPaiModelRetry");
          const health = props.useProjection("workPaiRunHealth");
          const nativeRows = useNativeRows(props.pendingInputs.length && (project || isClaudeSession(props.sessionId))
            ? { ...props, pendingInputs: props.pendingInputs.map(pendingSkillInput) } : props);
          const conversationId = project && !project.archived && project.viewId === props.sessionId && project.sessionId;
          const remindersEnabled = useSyncExternalStore(unattendedReminders.subscribe, unattendedReminders.getSnapshot);
          const reply = remindersEnabled && conversationId && completedProjectReply2(nativeRows);
          const mountedChat = useRef();
          useEffect(() => {
            const opening = mountedChat.current !== conversationId;
            if (nativeRows.length) mountedChat.current = conversationId;
            if (reply) return observeProjectReply2(conversationId, reply, acknowledged, opening);
          }, [conversationId, reply?.nodeKey, reply?.messageId, nativeRows.length > 0]);
          let compactionKey;
          const rows = nativeRows.flatMap((row) => {
            if (row.key !== "running") {
              const { nodeKey, nodeStore } = row.props;
              const node = nodeKey && nodeStore.get(nodeKey);
              if (isWorkerCompaction(node) && node.data.status === "running") compactionKey = nodeKey;
              return [row];
            }
            if (project && !row.props.holding && !hasCurrentTurn2(nativeRows, row.props.startTime)) return [];
            return [h(ProcessingTail, {
              ...row.props,
              compactionKey,
              useChatNode: props.useChatNode,
              waitingForWrite: Boolean(project && waitingForWrite),
              modelRetry: project && modelRetry,
              health,
              key: row.key
            })];
          });
          return project || mainSession && mainSession === props.sessionId ? groupRouterTurnRows(
            rows,
            Boolean(project),
            (turn) => props.renderFactorySlot("workPai.voice.liveReplyActions", { sessionId: props.sessionId, turn, useChat: props.useChat })
          ) : rows;
        };
      });
    }
    function installWorkerChatNodes(slots) {
      const processLabels = /* @__PURE__ */ new Set([
        "message.turnProcess.worked",
        "message.turnProcess.took",
        "message.turnProcess.failed",
        "message.stopped"
      ]);
      return wrapSlotEntries(slots, "conversation.chat.node", (options, original) => {
        if (options.key === "turn-error") return function WorkerTurnError(props) {
          useUiLocale();
          const { node } = props;
          const message = modelFailureText(node.data.code, node.data.message);
          if (message === node.data.message) return h(original, props);
          return h(original, { ...props, node: { ...node, data: { ...node.data, message } } });
        };
        if (options.key !== "turn-process") return;
        return function WorkerTurnProcess(props) {
          const worker = useContext(WorkerControlsContext);
          const taskChat = useContext(TaskReferenceContext);
          const node = taskChat ? props.node : withWorkerMessageTime2(props.node);
          const count = props.node.data.subagentCount;
          if (!worker || !count) return h(original, { ...props, node });
          const t = (key, params) => processLabels.has(key) ? uiText("{0} 个子 Agent · {1}", "{0} subagents · {1}", count, props.t(key, params)) : props.t(key, params);
          return h(original, { ...props, node, t });
        };
      });
    }
    function WorkerSubagentCount({ useProjection }) {
      useUiLocale();
      const agents = Object.values(useProjection("workPaiWorkerSubagents") ?? {}) as { state: string }[];
      if (!agents.length) return null;
      const counts = /* @__PURE__ */ new Map();
      for (const { state } of agents) counts.set(state, (counts.get(state) ?? 0) + 1);
      const summary = ["running", "completed", "failed", "interrupted"].filter((state) => counts.has(state)).map((state) => `${counts.get(state)} ${statusLabels[state]}`).join(" · ");
      return h(
        "div",
        { className: "workpai-worker-subagent-count", role: "status" },
        h(IconUsersOutlineRegular, { size: 14, "aria-hidden": true }),
        h("span", null, uiText("{0} 个子 Agent", "{0} subagents", agents.length)),
        summary && h("span", null, `· ${summary}`)
      );
    }
    const subagentDots = { running: "ongoing", completed: "done", failed: "error", interrupted: "warning" };
    const subagentPhases = {
      get "waiting-model"() {
        return uiText("等待模型输出", "Waiting for model output");
      },
      get reasoning() {
        return uiText("正在推理", "Reasoning");
      },
      get "receiving-text"() {
        return uiText("正在接收回复", "Receiving reply");
      },
      get "preparing-tool"() {
        return uiText("正在生成工具调用", "Preparing tool call");
      },
      get "running-tool"() {
        return uiText("正在调用工具", "Using tool");
      },
      get "retrying-model"() {
        return uiText("正在重试模型", "Retrying model request");
      },
      get "waiting-next"() {
        return uiText("等待下一步", "Waiting for next step");
      }
    };
    function WorkerSubagent({ source, callId, phase, block }) {
      useUiLocale();
      const live = useSyncExternalStore(source.subscribe, source.getSnapshot);
      const result = phase === "result" ? block.meta : void 0;
      const progress = result ?? live?.[callId] ?? {};
      const fallback = phase !== "result" ? "running" : block.error?.code === "interrupted" ? "interrupted" : block.isError ? "failed" : "completed";
      const state = progress.state ?? fallback;
      const label = progress.label ?? progress.agentType ?? uiText("子 Agent", "Subagent");
      const liveLabel = state === "running" && subagentPhases[progress.phase];
      const [expanded, setExpanded] = useState(false);
      const [now, setNow] = useState(Date.now);
      useEffect(() => {
        if (!expanded || state !== "running") return;
        setNow(Date.now());
        const timer = setInterval(() => setNow(Date.now()), 1e3);
        return () => clearInterval(timer);
      }, [expanded, state]);
      const startedAt = Date.parse(progress.at);
      const endTime = state === "running" ? now : Date.parse(progress.finishedAt);
      const elapsed = state === "running" && Number.isFinite(startedAt) ? Math.max(progress.durationMs ?? 0, endTime - startedAt) : progress.durationMs ?? endTime - startedAt;
      const duration2 = (milliseconds) => {
        const seconds = Math.max(0, Math.floor(milliseconds / 1e3));
        return seconds < 60 ? uiText("{0} 秒", "{0}s", seconds) : uiText("{0} 分 {1} 秒", "{0}m {1}s", Math.floor(seconds / 60), seconds % 60);
      };
      const phaseSince = Date.parse(progress.phaseSince);
      const lastActivityAt = Date.parse(progress.lastActivityAt);
      return h(
        "details",
        {
          className: "workpai-worker-subagent",
          "data-state": state,
          onToggle: (event) => setExpanded(event.currentTarget.open)
        },
        h(
          "summary",
          null,
          h(IconUsersOutlineRegular, { size: 14, "aria-hidden": true }),
          h("span", { className: "workpai-worker-subagent-label", title: label }, label),
          h(
            "span",
            { className: "workpai-worker-subagent-status" },
            h(StateDot, { state: subagentDots[state], size: 10 }),
            liveLabel || statusLabels[state]
          ),
          h(IconChevronDownOutlineRegular, { size: 12, "aria-hidden": true })
        ),
        h(
          "div",
          { className: "workpai-worker-subagent-details" },
          progress.agentType && progress.agentType !== label && h("div", null, uiText("类型 {0}", "Type: {0}", progress.agentType)),
          progress.parentLabel && h("div", null, uiText("上级 Agent {0}", "Parent agent: {0}", progress.parentLabel)),
          liveLabel && Number.isFinite(phaseSince) && h("div", null, uiText("当前阶段持续 {0}", "Current stage: {0}", duration2(now - phaseSince))),
          state === "running" && Number.isFinite(lastActivityAt) && h("div", null, uiText("最近活动 {0}前", "Last active {0} ago", duration2(now - lastActivityAt))),
          state === "running" && progress.phase === "retrying-model" && progress.retryAttempt !== void 0 && h("div", null, uiText("重试 {0}{1}", "Retry {0}{1}", progress.retryAttempt, progress.retryLimit ? ` / ${progress.retryLimit}` : "")),
          state === "running" && progress.activeTool && progress.activeTool !== progress.lastTool && h("div", null, uiText("当前工具 {0}", "Current tool: {0}", progress.activeTool)),
          progress.lastTool && h("div", { "data-field": "last-tool" }, [
            uiText("最近工具 {0}", "Last tool: {0}", progress.lastTool),
            progress.toolTarget,
            statusLabels[progress.toolState]
          ].filter(Boolean).join(" · ")),
          progress.toolCount !== void 0 && h("div", null, uiText("调用工具 {0} 次", "Tool calls: {0}", progress.toolCount)),
          Number.isFinite(startedAt) && h("div", null, uiText("开始于 {0}", "Started {0}", new Date(startedAt).toLocaleTimeString(uiText("zh-CN", "en-US")))),
          Number.isFinite(elapsed) && h("div", null, uiText("用时 {0}", "Elapsed: {0}", duration2(elapsed))),
          progress.summary && h("div", { "data-field": "summary" }, progress.summary)
        )
      );
    }
    const workerTaskDefinition = {
      kind: taskNodeKind,
      target: "chat",
      match: {
        [taskType](event) {
          const task = event.data;
          return event.ignorable && task?.direct && typeof task.taskId === "string" && typeof task.workerName === "string" && typeof task.prompt === "string" ? { id: task.taskId, role: "start" } : null;
        }
      },
      start: (_context, match) => match.event.data,
      buildViewNode(context) {
        if (!context.start) return null;
        const { event, location: location2 } = context.start;
        const dispatchTurn = location2.turn?.turn === event.data.turn ? location2.turn : void 0;
        const anchorSeq = Number.isFinite(event.data.anchorSeq) ? event.data.anchorSeq : dispatchTurn?.end ? dispatchTurn.end.seq + 0.2 : event.seq;
        return {
          key: context.key,
          kind: taskNodeKind,
          id: context.id,
          target: "chat",
          anchorSeq,
          location: { kind: "session" },
          visibility: "visible",
          groupTree: "turn",
          data: context.state
        };
      }
    };
    const executionLabels = {
      get "waiting-workspace-write"() {
        return uiText("等待工作区写入", "Waiting for workspace write access");
      },
      get "waiting-model"() {
        return uiText("等待模型响应", "Waiting for model response");
      },
      get "receiving-model"() {
        return uiText("正在接收模型输出", "Receiving model output");
      },
      get "receiving-reasoning"() {
        return uiText("正在接收推理", "Receiving reasoning");
      },
      get "receiving-text"() {
        return uiText("正在接收回复正文", "Receiving response text");
      },
      get "receiving-tool"() {
        return uiText("正在接收工具调用参数", "Receiving tool arguments");
      },
      get "retrying-model"() {
        return uiText("等待模型重试", "Waiting to retry");
      },
      get compacting() {
        return uiText("正在压缩上下文", "Compacting context");
      },
      get stopping() {
        return uiText("正在停止任务", "Stopping task");
      },
      get continuing() {
        return uiText("正在接续会话", "Resuming chat");
      }
    };
    function executionLabel(task) {
      const stage = task.execution?.stage;
      if ((stage === "stopping" || stage === "continuing") && isActive(task)) return executionLabels[stage];
      if (taskPhase(task) !== "running") return void 0;
      if (task.toolRunning ?? task.activity?.some((entry) => entry.state === "running")) return uiText("正在调用工具", "Using tool");
      return Object.hasOwn(executionLabels, stage) ? executionLabels[stage] : void 0;
    }
    function groupTaskExecutionLabel(task) {
      const stage = task.execution?.stage;
      if (taskPhase(task) === "running" && stage !== "stopping" && stage !== "continuing") {
        if (stage === "retrying-model") return executionLabels[stage];
        const progress = task.subagentProgress;
        if (progress?.phase === "waiting" && progress.running > 0) return uiText("等待子 Agent · 还有 {0} 个在执行", "Waiting for subagents · {0} running", progress.running);
        if (progress?.phase === "summarizing") return uiText("正在汇总结果", "Summarizing results");
      }
      return executionLabel(task);
    }
    function duration(seconds) {
      if (seconds < 60) return uiText("{0} 秒", "{0}s", seconds);
      const minutes = Math.floor(seconds / 60);
      if (minutes < 60) return uiText("{0} 分 {1} 秒", "{0}m {1}s", minutes, seconds % 60);
      return uiText("{0} 小时 {1} 分", "{0}h {1}m", Math.floor(minutes / 60), minutes % 60);
    }
    function TaskStatusSymbol({ phase }) {
      const Icon = phase === "completed" || phase === "transferred" ? IconCheckOutlineRegular : phase === "failed" || phase === "cancelled" || phase === "interrupted" ? IconCloseOutlineRegular : phase === "queued" ? IconClockOutlineRegular : null;
      return h("span", { className: "workpai-worker-task-symbol", "aria-hidden": true }, Icon && h(Icon, { size: 13 }));
    }
    function windowApprovalText({ tool, path, scope, windowAppId, windowAction, preview, uncertain }) {
      if (tool === "WindowHandoff") return {
        title: uncertain ? uiText("操作可能已执行，请接管并核对窗口", "The action may have run. Take over and check the window.") : uiText("请接管窗口", "Take over this window"),
        description: uiText(
          "窗口 {0}\n本轮自动操作已停止。请直接在应用里处理登录、验证或系统权限。不要把密码或验证码发到聊天中。确认后不会自动恢复操作。",
          "Window {0}\nAutomation has stopped for this turn. Complete sign-in, verification or system prompts in the app. Keep credentials out of chat. Acknowledging this will not resume automation.",
          path
        ),
        allowLabel: uiText("我来处理", "I’ll take over")
      };
      if (tool !== "WindowOperation") return;
      const action = {
        inspect: uiText("读取窗口控件", "read the window controls"),
        invoke: uiText("触发控件", "invoke the control"),
        select: uiText("选择项目", "select the item"),
        setValue: uiText("填写控件", "fill the field"),
        scroll: preview?.direction === "up" ? uiText("向上滚动", "scroll up") : uiText("向下滚动", "scroll down")
      }[windowAction];
      return {
        title: uiText("允许 Worker {0}？", "Allow the Worker to {0}?", action),
        description: [
          uiText("窗口 {0}\n应用 {1}", "Window {0}\nApp {1}", path, scope),
          windowAppId && windowAppId !== scope && uiText("应用标识 {0}", "App ID {0}", windowAppId),
          preview && uiText("控件 {0}", "Control {0}", [preview.role, preview.name, preview.automationId].filter(Boolean).join(" · ") || preview.target),
          windowAction === "setValue" && uiText("写入内容 {0}", "Text to enter {0}", JSON.stringify(preview?.value)),
          windowAction === "inspect" ? uiText(
            "本轮仅允许读取此窗口中的控件和文本。每次操作或截图都会单独询问。",
            "Read controls and text in this window for this turn. Each action and screenshot needs separate approval."
          ) : uiText(
            "仅执行这一次操作，随后读取窗口状态。拒绝后将停止本轮窗口控制。",
            "Perform this action once and read the resulting state. Rejecting stops window control for this turn."
          )
        ].filter(Boolean).join("\n")
      };
    }
    function fileApprovalAction({ tool, overwrite }) {
      if (overwrite) return uiText("覆盖已有文件", "overwrite an existing file");
      if (tool === "Write") return uiText("写入文件", "write a file");
      if (tool === "Edit") return uiText("编辑文件", "edit a file");
      if (tool === "NotebookEdit") return uiText("编辑笔记本", "edit a notebook");
      return tool;
    }
    function WorkerApprovalCard({ approval, sessionId, renderFactorySlot }) {
      useUiLocale();
      const [error, setError] = useState("");
      async function decide(decision) {
        setError("");
        try {
          await update(`/approvals/${encodeURIComponent(approval.id)}`, "POST", { decision, conversationId: sessionId }, sessionId);
        } catch (failure) {
          setError(failure.message || uiText("提交审批失败，请重试。", "Could not submit approval. Try again."));
          void refreshConversationSnapshot(sessionId);
          throw failure;
        }
      }
      return h(
        "section",
        {
          className: "workpai-worker-approval",
          "data-worker-approval-id": approval.id,
          // DSH normally accepts Enter in the scrollable detail pane. Require explicit button activation here.
          onKeyDownCapture: approval.tool === "WorkspaceCommand" ? (event) => {
            if (event.key === "Enter" && !event.target.closest("button")) event.preventDefault();
          } : undefined,
          "aria-label": uiText("Worker 权限审批", "Worker approval")
        },
        renderFactorySlot("conversation.approval.card", {
          requestKey: approval.id,
          subject: { name: approval.workerName },
          ...windowApprovalText(approval) ?? otherApprovalText(approval),
          canAnswer: () => true,
          onAllow: () => decide("allow"),
          onReject: () => decide("deny")
        }),
        h(ErrorMessage, null, error)
      );
    }
    function otherApprovalText(approval) {
      const browserCheck = approval.tool === "BrowserCheck";
      const playwright = approval.tool === "PlaywrightCheck";
      const windowScreenshot = approval.tool === "WindowScreenshot";
      const testWindow = approval.tool === "TestWindow";
      const region = windowScreenshot && approval.region;
      const sidebarBrowser = approval.tool === "SidebarBrowser";
      const terminal = approval.tool === "WorkspaceCommand";
      const windowsDiagnosis = approval.tool === "WindowsSandboxDiagnosis";
      const webAction = sidebarBrowser && {
        read: uiText("查看网页", "read the page"),
        screenshot: uiText("截取网页", "capture a screenshot"),
        click: uiText("点击网页控件", "click a page control"),
        fill: uiText("填写网页控件", "fill in a field"),
        press: uiText("在网页按键", "press a key on the page")
      }[approval.browserAction];
      const action = windowsDiagnosis ? uiText("检查并修复 Windows 目录权限", "check and repair Windows folder permissions") : terminal ? uiText("在沙箱外运行这条命令", "run this command outside the sandbox") : windowScreenshot ? approval.controlled ? uiText("截取已确认的窗口", "capture the approved window") : uiText("截取测试窗口", "capture the test window") : playwright ? uiText("在后台验收项目网页", "check the project website in the background") : browserCheck ? uiText("运行浏览器验收", "run browser checks") : testWindow ? uiText("操作这个测试窗口", "operate this test window") : sidebarBrowser ? webAction : fileApprovalAction(approval);
      return {
        title: uiText("允许 Worker {0}？", "Allow the Worker to {0}?", action),
        description: windowsDiagnosis ? uiText(
          "检查目标 {0}\n可修改范围 {1}\n脚本可能为当前 Windows 用户补充目录控制权限，也可能移除造成冲突的应用访问条目。改动前会保存恢复记录。",
          "Target: {0}\nAllowed scope: {1}\nThe script may grant the current Windows user folder access or remove conflicting app permissions. A recovery record will be saved before changes.",
          approval.path,
          approval.scope
        ) : terminal ? uiText(
          "以当前系统用户权限运行，仅此一次。命令可能修改工作区外的文件。\n工作目录 {0}\n申请理由 {1}\n\n执行命令\n{2}",
          "Run once with your system account’s permissions. This command may modify files outside the workspace.\nWorking directory  {0}\nReason  {1}\n\nCommand\n{2}",
          approval.path,
          approval.justification,
          approval.command
        ) : browserCheck ? uiText("{0} · {1} px · 检查布局并保存截图", "{0} · {1} px · Check layout and save screenshot", approval.path, approval.widths.join(uiText("、", ", "))) : testWindow ? uiText(
          "窗口 {0}\n应用 {1}\n本轮允许查看控件、点击、填写、选择和滚动。停止任务可撤销授权。",
          "Window: {0}\nApp: {1}\nAllow inspecting, clicking, filling, selecting and scrolling during this turn. Stop the task to revoke access.",
          approval.path,
          approval.scope
        ) : windowScreenshot ? `${approval.path} · ${region ? uiText(
          "{0}偏移 ({1}, {2}) · {3} × {4} px",
          "{0} offset ({1}, {2}) · {3} × {4} px",
          region.anchor === "top-right" ? uiText("右上角", "Top right") : uiText("左上角", "Top left"),
          region.x,
          region.y,
          region.width,
          region.height
        ) : uiText("整个窗口", "Entire window")}` : playwright ? [
          approval.path,
          approval.viewports.map(({ width, height }) => `${width} × ${height}`).join(uiText("、", ", ")) + " px",
          approval.stepCount ? uiText("每个视口执行 {0} 步交互", "{0} steps per viewport", approval.stepCount) : uiText("检查页面布局", "Check page layout"),
          approval.screenshot?.target ? uiText("截取指定元素", "Capture selected element") : approval.screenshot?.region ? uiText("截取 {0} × {1} px 区域", "Capture {0} × {1} px region", approval.screenshot.region.width, approval.screenshot.region.height) : approval.screenshot && uiText("保存截图", "Save screenshot")
        ].filter(Boolean).join(" · ") : sidebarBrowser ? [approval.path, approval.browserTitle, approval.browserLabel, approval.preview].filter(Boolean).join(" · ") : approval.path
      };
    }
    const questionWaiting = { state: "open", waitState: "waiting", countdown: void 0, channel: "waterfall", closed: false };
    function WorkerQuestionForm({ question, sessionId, NativeQuestion, t }) {
      const occurrence = useId();
      const { pending, error, run } = useAction();
      const [draft] = useState(() => conversationStore(sessionId).questionDraft(question.id));
      const [adapter] = useState(() => {
        async function submit(payload) {
          try {
            await update(`/questions/${encodeURIComponent(question.id)}`, "POST", { conversationId: sessionId, ...payload }, sessionId);
          } catch (error2) {
            void refreshConversationSnapshot(sessionId);
            throw error2;
          }
        }
        const key = `workpai:${question.id}:${occurrence}`;
        return {
          matched: {
            key,
            questions: question.questions.map((item, index) => ({ ...item, id: String(index) })),
            dismissal: "cancel",
            liveKeys: () => [key],
            holdFocus: noAction,
            releaseFocus: noAction,
            takeTime: noAction,
            engage: noAction,
            snapshot: () => questionWaiting,
            answer: ({ answers }) => submit({ answers: answers.map(({ selected, custom }) => ({ selected, ...custom && { custom } })) }),
            dismiss: () => submit({ cancel: true })
          },
          useQuestionCard: (_key, select) => select(questionWaiting),
          useStore(select) {
            const progress = useSyncExternalStore(draft.subscribe, draft.getSnapshot);
            return select({ progressByRequest: { [key]: progress } });
          },
          actions: { replace: (_key, progress) => draft.replace(progress), clear: noAction, prune: noAction }
        };
      });
      return h(
        "section",
        {
          className: "workpai-worker-question",
          "data-worker-question-id": question.id,
          "aria-label": uiText("{0}的问题", "Questions from {0}", question.workerName)
        },
        question.projectInstructionsPatch && h(
          "details",
          { className: "workpai-project-instructions-review", open: true },
          h("summary", null, uiText("项目约定变更", "Project instruction changes")),
          h("pre", null, question.projectInstructionsPatch)
        ),
        NativeQuestion ? h(NativeQuestion, { ...adapter, t }) : h(
          "div",
          { className: "workpai-worker-question-unavailable" },
          h("p", { role: "status" }, uiText("原生问答卡暂时无法加载。", "The question card is temporarily unavailable.")),
          h(Button, { variant: "outline", size: "sm", disabled: pending, onClick: () => void run(adapter.matched.dismiss) }, uiText("放弃整组问题", "Dismiss all questions")),
          h(ErrorMessage, null, error)
        )
      );
    }
    function AnchoredInteraction({ sessionId, id, children }) {
      useLayoutEffect(() => conversationStore(sessionId).anchorInteraction(id), [sessionId, id]);
      return children;
    }
    function GroupWorkerInteractions({ sessionId, WorkerQuestionCard, renderFactorySlot }) {
      const mainSession = useContext(MainChatSessionContext);
      const project = useContext(DirectProjectContext);
      if (project && isClaudeSession(sessionId)) {
        return h(GroupWorkerInteractionDock, {
          key: project.sessionId,
          sessionId: project.sessionId,
          directProject: true,
          WorkerQuestionCard,
          renderFactorySlot
        });
      }
      if (!mainSession || mainSession !== sessionId || isGlobalChat(sessionId)) return null;
      return h(GroupWorkerInteractionDock, { key: sessionId, sessionId, WorkerQuestionCard, renderFactorySlot });
    }
    function GroupWorkerInteractionDock({ sessionId, directProject, WorkerQuestionCard, renderFactorySlot }) {
      useUiLocale();
      const { data } = useConversationSnapshot(sessionId);
      const store = conversationStore(sessionId);
      const anchored = useSyncExternalStore(store.subscribe, store.interactionAnchors);
      const requests = (key, workerKey) => {
        const entries = data.tasks.flatMap((task) => groupTaskInteractions(task, key)) as { id: string; workerName?: string }[];
        if (data.directWorker) {
          const workerEntries = data[workerKey] as Record<string, { id: string; workerName?: string }[]> | undefined;
          const workerId = (data.projectWorker as { id?: string } | undefined)?.id ?? data.projectWorkerId;
          entries.push(...(workerId ? workerEntries?.[workerId] ?? [] : []));
        }
        return [...new Map(entries.filter((item) => !anchored.has(item.id)).map((item) => [item.id, item] as const)).values()];
      };
      const approvals = requests("approvals", "workerApprovals");
      const questions = requests("questions", "workerQuestions");
      if (approvals.length === 0 && questions.length === 0) return null;
      return h(
        "section",
        { className: "workpai-worker-interaction-dock", "aria-label": uiText("等待处理", "Pending") },
        ...approvals.map((approval) => h(WorkerApprovalCard, { key: approval.id, approval, sessionId, renderFactorySlot })),
        ...questions.map((question) => h(
          "div",
          { key: question.id },
          !directProject && h("div", { className: "workpai-worker-interaction-author" }, question.workerName),
          h(WorkerQuestionCard, { question, sessionId })
        ))
      );
    }
    function WorkerTaskCard({ node, sessionId, ...props }) {
      const project = useContext(DirectProjectContext);
      if (node.data.direct && project) sessionId = project.sessionId;
      const { taskId, prompt, title } = node.data;
      const snapshot = useConversationSnapshot(sessionId);
      const current = (snapshot.data.tasks ?? []).map(task2 => task2 as { id?: string }).find((task2) => task2.id === taskId);
      useEffect(() => {
        if (!current) void refreshConversationSnapshot(sessionId);
      }, [sessionId, taskId, current?.id]);
      const task = current ?? { prompt, title, status: "queued" };
      return h(
        "div",
        { className: "workpai-inline-task" },
        h(WorkerTaskRow, {
          ...props,
          task,
          current,
          taskId,
          sessionId,
          prompt,
          title,
          lookupError: !current && snapshot.error
        })
      );
    }
    function WorkerTaskRow({
      task,
      current,
      taskId,
      sessionId,
      prompt,
      title,
      lookupError,
      jumpToTask,
      WorkerQuestionCard,
      renderFactorySlot
    }) {
      useUiLocale();
      const phase = taskPhase(task);
      const active = isActive(task);
      const approvals = groupTaskInteractions(task, "approvals");
      const questions = groupTaskInteractions(task, "questions");
      const liveStage = approvals.length ? uiText("等待权限确认", "Waiting for approval") : questions.length ? uiText("等待用户回答", "Waiting for your answer") : groupTaskExecutionLabel(task);
      const label = liveStage ?? statusLabel(task);
      const taskTitle = task.title || title || uiText("任务", "Task");
      const { pending, error, run } = useAction();
      const card = h(
        "details",
        {
          className: "workpai-worker-task-card",
          "data-worker-task-id": taskId,
          "data-worker-session-id": sessionId,
          "data-worker-task-status": phase,
          "data-awaiting-approval": approvals.length ? "" : void 0,
          "data-awaiting-question": questions.length ? "" : void 0
        },
        h(
          "summary",
          null,
          h(TaskStatusSymbol, { phase }),
          h("strong", { className: "workpai-worker-task-title", title: taskTitle }, taskTitle),
          h(
            "span",
            { className: "workpai-worker-task-badges" },
            h("span", { className: "workpai-worker-task-badge", role: "status" }, label)
          ),
          h(IconChevronDownOutlineRegular, { className: "workpai-worker-task-chevron", size: 14, "aria-hidden": true })
        ),
        h(
          "div",
          { className: "workpai-worker-task-body" },
          (task.prompt || prompt) && h("div", { className: "workpai-worker-task-request" }, h("p", null, task.prompt || prompt)),
          !active && phase !== "completed" && task.progress && h("p", { className: "workpai-worker-muted" }, task.progress),
          phase === "failed" && h(ErrorMessage, null, modelFailureText(task.errorCode, task.error)),
          lookupError && h(ErrorMessage, null, lookupError),
          h(ErrorMessage, null, error),
          h(
            "div",
            { className: "workpai-worker-task-controls" },
            current && active && h("button", {
              type: "button",
              disabled: pending,
              onClick: () => void run(() => update(`${taskPath(taskId)}/cancel`, "POST", void 0, sessionId))
            }, uiText("取消任务", "Cancel task")),
            h(TaskJumpButton, {
              className: "workpai-worker-task-conversation-link",
              sessionId,
              taskId,
              jumpToTask
            }, uiText("查看执行记录", "View execution history"))
          )
        )
      );
      return h(
        "div",
        { className: "workpai-worker-task-row" },
        card,
        ...approvals.map((approval) => h(
          AnchoredInteraction,
          { key: approval.id, id: approval.id, sessionId },
          h(WorkerApprovalCard, { approval, sessionId, renderFactorySlot })
        )),
        ...questions.map((question) => h(
          AnchoredInteraction,
          { key: question.id, id: question.id, sessionId },
          h(WorkerQuestionCard, { question, sessionId })
        ))
      );
    }
    function installWorkerViews(ctx, MemoryStatusMonitor) {
      const header = wrapSlotEntries(ctx.slots, "conversation.session.header", (_options, original) => {
        return function ConversationWithWorkerHeader(props) {
          const project = useContext(DirectProjectContext);
          if (!project) return h(original, props);
          return h(
            Fragment,
            null,
            project.workspaceId && !props.hideChrome && h(MemoryStatusMonitor, { sessionId: project.sessionId, workspaceId: project.workspaceId }),
            h(original, {
              ...props,
              renderSlot(name, owner, options) {
                if (["conversation.session.header.lineage", "conversation.session.header.actions"].includes(name)) return null;
                if (name === "conversation.session.header.corner") {
                  return h(
                    Fragment,
                    null,
                    project.workspaceId && !project.standalone && !project.archived && h(Button, {
                      type: "button",
                      size: "sm",
                      "aria-expanded": project.assistantOpen,
                      "data-project-assistant-toggle": "",
                      onClick: project.assistantOpen ? project.closeAssistant : project.openAssistant
                    }, uiText("项目助手", "Project assistant")),
                    h(WorktreeReviewButton, { useProjection: props.useProjection }),
                    project.owner && h(props.SessionProvider, { session: project.owner }, props.renderSlot(name, owner, options))
                  );
                }
                return props.renderSlot(name, owner, options);
              }
            })
          );
        };
      });
      return header;
    }
    function WorktreeReviewButton({ useProjection }) {
      useUiLocale();
      const project = useContext(DirectProjectContext);
      const worktree = useProjection("workPaiWorktreeDirectory");
      if (!project || !worktree) return null;
      return h(Button, { type: "button", size: "sm", onClick: project.openWorktreeReview, "data-worktree-review": "" }, uiText("审阅改动", "Review changes"));
    }
    function WorktreeReview({ sessionId, onClose }) {
      const { pending, error, run } = useAction();
      const [preview, setPreview] = useState(null);
      const [loadError, setLoadError] = useState("");
      const [revision, reload] = useState(0);
      const [result, setResult] = useState(null);
      const url = `/api/workspace/worktree-changes?sessionId=${encodeURIComponent(sessionId)}`;
      useEffect(() => {
        const controller = new AbortController();
        void fetch(url, { signal: controller.signal, cache: "no-store" }).then(async (response) => {
          const value = await response.json();
          if (!response.ok) throw new Error(value.error);
          if (!controller.signal.aborted) setPreview(value);
        }).catch((failure) => {
          if (!controller.signal.aborted) setLoadError(failure.message);
        });
        return () => controller.abort();
      }, [url, revision]);
      async function applyChanges() {
        const response = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", "x-workpai-review": "1" },
          body: JSON.stringify({ token: preview.token })
        });
        const value = await response.json();
        if (!response.ok) throw new Error(value.error);
        setResult(value);
      }
      return h(
        Modal,
        {
          open: true,
          title: uiText("审阅工作树改动", "Review worktree changes"),
          closeLabel: uiText("关闭", "Close"),
          description: preview ? uiText("目标分支 {0} · 应用后在项目目录保留为本地改动", "Target branch: {0} · Applied changes will remain local in the project folder", preview.target) : void 0,
          onClose: () => {
            if (!pending) onClose();
          },
          footer: h(
            Fragment,
            null,
            h(Button, { variant: "outline", disabled: pending, onClick: onClose }, result ? uiText("完成", "Done") : uiText("关闭", "Close")),
            (loadError || error && !pending) && h(Button, { variant: "outline", onClick: () => {
              setLoadError("");
              setPreview(null);
              void run(async () => reload((value) => value + 1));
            } }, uiText("重新审阅", "Review again")),
            preview?.diff && !result && !error && h(Button, {
              variant: "primary",
              disabled: pending,
              onClick: () => void run(applyChanges)
            }, pending ? uiText("正在应用…", "Applying…") : uiText("应用到项目", "Apply to project"))
          )
        },
        h(ErrorMessage, null, error || loadError),
        result ? h("p", { role: "status" }, result.verificationQueued ? uiText("已应用到项目，整体验证已交给原会话。", "Applied to project. The original chat will handle verification.") : uiText("已应用到项目。", "Applied to project.")) : preview ? preview.diff ? h("pre", { className: "workpai-worktree-diff", tabIndex: 0 }, preview.diff) : h("p", { role: "status" }, uiText("没有待应用的改动。", "No changes to apply.")) : !loadError && h("p", { role: "status" }, uiText("正在读取改动…", "Loading changes…"))
      );
    }
    function WorkerConversationContent({ renderFactorySlot }) {
      return renderFactorySlot("conversation.content", { variant: "embedded", phase: "active", hero: false });
    }
    function ToolImageResult({ phase, block, useDisclosure, loadImage, renderFactorySlot, emptyTitle = uiText("截取应用窗口", "Capture app window"), hideSuccessfulDetails = false }) {
      useUiLocale();
      const { expanded, toggle } = useDisclosure();
      const content = phase === "result" ? block.content ?? [] : [];
      const images = content.filter((part) => part.type === "image").map(({ attachment }) => ({ attachment }));
      if (phase === "result" && !block.isError && !images.length && block.meta?.workPaiSavedImage) {
        images.push({ attachment: block.meta.workPaiSavedImage });
      }
      const text = content.find((part) => part.type === "text")?.text;
      const imageCount = images.length;
      const title = imageCount ? uiText("{0} {1} 张图像", "{0} {1} images", block.meta?.workPaiImagesOnlySaved ? uiText("已保存", "Saved") : uiText("已查看", "Viewed"), imageCount) : emptyTitle;
      const status = phase !== "result" ? uiText("进行中", "In progress") : block.isError ? uiText("失败", "Failed") : uiText("已完成", "Completed");
      return h(
        "div",
        { className: "workpai-desktop-step" },
        h(
          "button",
          {
            type: "button",
            className: "workpai-desktop-step-toggle",
            "aria-expanded": expanded,
            disabled: phase !== "result",
            onClick: toggle
          },
          h(IconLayersOutlineRegular, { size: 14, "aria-hidden": true }),
          h("span", { className: "workpai-desktop-step-label" }, title),
          !imageCount && h("span", { className: "workpai-desktop-step-status" }, status),
          phase === "result" && h(expanded ? IconChevronUpOutlineRegular : IconChevronDownOutlineRegular, { size: 14, "aria-hidden": true })
        ),
        expanded && phase === "result" && h(
          "div",
          { className: "workpai-desktop-step-body" },
          imageCount > 0 && renderFactorySlot("conversation.images.content", {
            images,
            loadImage,
            align: "start",
            compact: true,
            thumbnail: true
          }),
          text && (!hideSuccessfulDetails || block.isError || !imageCount) && h("p", null, text)
        )
      );
    }
    class WorkerChatBoundary extends Component {
      state = { failed: false };
      static getDerivedStateFromError() {
        return { failed: true };
      }
      componentDidCatch(error) {
        this.props.onFailure(error);
      }
      render() {
        return this.state.failed ? null : this.props.children;
      }
    }
    function useNativeChildChat(sessions, sessionId, path, onFailure, projectRecord) {
      const [reference, setReference] = useState(null);
      useEffect(() => {
        const controller = new AbortController();
        const { signal } = controller;
        let retained;
        async function prepare() {
          try {
            const result = await request(`${path}/native`, "POST", {}, signal);
            signal.throwIfAborted();
            if (typeof result?.sessionId !== "string" || !result.sessionId) throw new Error(uiText("会话未登记。", "Chat not registered."));
            const target = projectRecord ? result.sessionId : { parentSessionId: sessionId, childSessionId: result.sessionId, mode: "continuable" };
            retained = await retainRegisteredSession(sessions, target, signal);
            if (signal.aborted) return retained.release();
            const { session } = await retained.ready;
            signal.throwIfAborted();
            const { openState, openError } = session.getSnapshot();
            if (openState === "error") throw new Error(openError?.message || uiText("无法打开会话历史。", "Could not open chat history."));
            setReference(retained);
          } catch (error) {
            if (!signal.aborted) onFailure(error);
          }
        }
        void prepare();
        return () => {
          controller.abort();
          retained?.release();
        };
      }, [sessions, sessionId, path, onFailure, projectRecord]);
      return reference;
    }
    function DirectProjectConversation({ sessions, conversation, uiConversation, MainPanel, props, sessionId, workerId, assistant, projectTrials }) {
      const [error, setError] = useState(null);
      const [attempt, retry] = useState(0);
      const path = `/conversations/${encodeURIComponent(sessionId)}/workers/${encodeURIComponent(workerId)}`;
      return h(DirectProjectChat, {
        key: attempt,
        sessions,
        conversation,
        uiConversation,
        MainPanel,
        props,
        path,
        sessionId,
        assistant,
        error,
        setError,
        projectTrials,
        retry: () => {
          setError(null);
          retry((value) => value + 1);
        }
      });
    }
    function DirectProjectChat({ sessions, conversation, uiConversation, MainPanel, props, path, sessionId, assistant, error, setError, retry, projectTrials }) {
      const reference = useNativeChildChat(sessions, sessionId, path, setError, true);
      useLayoutEffect(() => {
        if (!reference || !assistant.workspaceId || assistant.standalone || assistant.archived) return;
        return changes?.activate(sessionId, reference.binding.eventSource);
      }, [reference, sessionId, assistant.workspaceId, assistant.standalone, assistant.archived]);
      const [owner, setOwner] = useState(null);
      const [reviewOpen, setReviewOpen] = useState(false);
      const historicalSource = useSyncExternalStore(historicalMemorySource.subscribe, historicalMemorySource.getSnapshot);
      useEffect(() => () => {
        if (historicalMemorySource.getSnapshot()?.conversationId === sessionId) historicalMemorySource.set(null);
      }, [sessionId]);
      useEffect(() => {
        const controller = new AbortController();
        const { signal } = controller;
        let retained;
        async function openOwner() {
          retained = await retainRegisteredSession(sessions, sessionId, signal);
          if (signal.aborted) return retained.release();
          await retained.ready;
          if (!signal.aborted) setOwner(retained);
        }
        void openOwner().catch((error2) => {
          if (!signal.aborted) setError(error2);
        });
        return () => {
          controller.abort();
          retained?.release();
        };
      }, [sessions, sessionId, setError]);
      const useSession = useMemo(() => {
        const source = reference?.binding.session;
        if (!source) return void 0;
        const subscribe = source.subscribe.bind(source);
        const getSnapshot = source.getSnapshot.bind(source);
        return (select) => select(useSyncExternalStore(subscribe, getSnapshot));
      }, [reference]);
      useEffect(() => {
        const parent = sessions.binding(sessionId);
        if (!parent || !reference || assistant.archived) return;
        const input = conversation.input.for(parent.ctx);
        function transfer() {
          const { draft, draftRev } = input.state.getSnapshot();
          if (!draft.trim()) return;
          const outcome = conversation.input.requestDraftInitialization(reference.binding, { prompt: draft, whenDraftExists: "append" });
          if (outcome === "applied") parent.ctx.bail("slash/input-insert-text", {
            text: "",
            span: { start: 0, end: draft.length, draftRev }
          });
        }
        transfer();
        return input.state.subscribe(transfer);
      }, [sessions, conversation, sessionId, reference, assistant.archived]);
      useEffect(() => {
        if (!reference || assistant.archived) return;
        const trial = projectTrials.get(sessionId);
        if (!trial) return;
        projectTrials.delete(sessionId);
        const input = conversation.input.for(reference.binding.ctx);
        const { draftRev, occurrences } = input.state.getSnapshot();
        if (!occurrences.some((item) => item.source === trial.source && item.ref === trial.ref) && !input.insertReference(trial, { start: 0, end: 0, draftRev })) {
          input.notify("error", uiText("当前草稿正在处理，请稍后再试。", "This draft is being processed. Try again later."));
          return;
        }
        input.focus();
      }, [conversation, projectTrials, sessionId, reference, assistant.archived]);
      if (error) return h(
        "div",
        { className: "workpai-worker-notice", role: "alert" },
        error.message,
        h(Button, { onClick: retry }, uiText("重试", "Retry"))
      );
      if (!reference) return null;
      const views = uiConversation.binding(reference.binding).snapshot;
      return h(
        "div",
        {
          className: "workpai-direct-project-chat",
          "data-project-session": sessionId,
          "data-claude-session": reference.sessionId
        },
        h(
          DirectProjectContext.Provider,
          { value: { sessionId, viewId: reference.sessionId, owner, ...assistant, openWorktreeReview: () => setReviewOpen(true) } },
          h(
            WorkerControlsContext.Provider,
            { value: true },
            h(
              props.SessionProvider,
              { session: reference },
              h(MainPanel, {
                ...props,
                sessionId: reference.sessionId,
                useSession,
                useConversation: (select) => select(useSyncExternalStore(views.subscribe, views.getSnapshot)),
                renderFactorySlot(name, owner2, options) {
                  return props.renderFactorySlot(name, name === "conversation.content" ? { ...owner2, projectSessionId: sessionId } : owner2, options);
                }
              })
            )
          )
        ),
        reviewOpen && h(WorktreeReview, { sessionId, onClose: () => setReviewOpen(false) }),
        historicalSource?.conversationId === sessionId && h(HistoricalMemorySource, { source: historicalSource })
      );
    }
    function HistoricalMemorySource({ source }) {
      const target = useRef(null);
      useEffect(() => {
        const frame = requestAnimationFrame(() => {
          target.current?.focus({ preventScroll: true });
          target.current?.scrollIntoView({ block: "center" });
        });
        return () => cancelAnimationFrame(frame);
      }, [source]);
      return h(
        Modal,
        { open: true, title: uiText("来源会话历史", "Source chat history"), closeLabel: uiText("返回当前对话", "Back to current chat"), onClose: () => historicalMemorySource.set(null) },
        h("div", { className: "workpai-memory-history-window" }, source.context.map((turn) => h(
          "section",
          { key: turn.id },
          turn.messages.map((row) => {
            const selected = row.id === source.messageId;
            return h(
              "article",
              {
                key: row.id,
                ref: selected ? target : null,
                tabIndex: selected ? -1 : void 0,
                "data-memory-source-target": selected || void 0
              },
              h("small", null, row.role === "user" ? uiText("我", "Me") : "Worker"),
              h("p", { className: "workpai-memory-text" }, row.text)
            );
          })
        )))
      );
    }
    function TaskJumpButton({ sessionId, taskId, jumpToTask, className, children, title }) {
      const { pending, error, run } = useAction();
      return h(
        Fragment,
        null,
        h("button", {
          type: "button",
          className,
          title,
          disabled: pending,
          onClick: () => void run(() => jumpToTask(sessionId, taskId))
        }, children),
        h(ErrorMessage, null, error)
      );
    }
    const taskReferenceDefinition = {
      kind: taskReferenceKind,
      target: "chat",
      match: {
        [taskReferenceType](event) {
          return event.ignorable && typeof event.data?.id === "string" && Array.isArray(event.data.references) ? { id: event.data.id, role: "start" } : null;
        }
      },
      start: (_context, match) => match.event.data.references,
      buildViewNode(context) {
        if (!context.start) return null;
        return {
          key: context.key,
          kind: taskReferenceKind,
          id: context.id,
          target: "chat",
          anchorSeq: context.start.event.seq,
          location: { kind: "session" },
          visibility: "visible",
          groupTree: "turn",
          data: context.state
        };
      }
    };
    const taskChatInputSlots = /* @__PURE__ */ new Set([
      "conversation.input.attachments",
      "conversation.input.overlay",
      "conversation.input.left",
      "conversation.input.right",
      "conversation.input.model",
      "conversation.input.permission",
      "conversation.input.plan",
      "conversation.input.activity"
    ]);
    function TaskQuestionReferences({ node }) {
      const locate = useContext(TaskReferenceContext);
      return locate && h(
        "ul",
        { className: "workpai-task-answer-references", "aria-label": uiText("引用任务", "Referenced tasks") },
        node.data.map((item) => h(
          "li",
          { key: item.id },
          h(Button, { type: "button", size: "sm", onClick: () => locate(item.id) }, item.title)
        ))
      );
    }
    function ProjectAssistantChat({ sessions, SessionProvider, renderFactorySlot, locate, workspaceId }) {
      const [error, setError] = useState(null);
      const path = `/projects/${encodeURIComponent(workspaceId)}/assistant`;
      const reference = useNativeChildChat(sessions, void 0, path, setError, true);
      if (error) return h(ErrorMessage, null, error.message || uiText("无法打开项目助手。", "Could not open the project assistant."));
      if (!reference) return h("p", { role: "status" }, uiText("正在打开项目助手…", "Opening project assistant…"));
      return h(
        "div",
        { className: "workpai-worker-native workpai-native-task-chat", "data-task-question-session": reference.sessionId },
        h(
          WorkerChatBoundary,
          { onFailure: setError },
          h(
            TaskReferenceContext.Provider,
            { value: locate },
            h(SessionProvider, { session: reference }, h(WorkerConversationContent, { renderFactorySlot }))
          )
        )
      );
    }
    function ConversationSidePane({ area, shown = true, drawer, label, className, onClose, children }) {
      return h(
        Fragment,
        null,
        shown && drawer && h("button", {
          className: "workpai-worker-backdrop",
          type: "button",
          "aria-label": uiText("返回主会话", "Back to main chat"),
          tabIndex: -1,
          onClick: onClose
        }),
        h("aside", {
          ref: area,
          className: `workpai-worker-pane${className ? ` ${className}` : ""}`,
          "data-workpai-worker-pane": "",
          hidden: !shown,
          "aria-label": label,
          onKeyDown(event) {
            if (drawer && event.key === "Escape" && !event.defaultPrevented && !event.target.closest('[role="menu"], [role="dialog"], [aria-expanded="true"]')) {
              event.stopPropagation();
              onClose();
            }
          }
        }, children)
      );
    }
    function ProjectAssistant({ workspaceId, sessions, SessionProvider, renderFactorySlot, onClose, locate, drawer }) {
      const [revision, setRevision] = useState(0);
      const [confirmClear, setConfirmClear] = useState(false);
      const clear = useAction();
      return h(
        Fragment,
        null,
        h(
          ConversationSidePane,
          { drawer, label: uiText("项目助手侧栏", "Project assistant sidebar"), className: "workpai-project-assistant", onClose },
          h(ProjectAssistantHeader, { onClose, onClear: () => setConfirmClear(true) }),
          h(ProjectAssistantChat, { key: revision, workspaceId, sessions, SessionProvider, renderFactorySlot, locate })
        ),
        h(Modal, {
          open: confirmClear,
          title: uiText("清空项目助手对话？", "Clear project assistant chat?"),
          closeLabel: uiText("关闭", "Close"),
          tone: "warning",
          description: uiText("将删除此工作区的问答记录。", "This deletes the Q&A history for this workspace."),
          onClose: () => {
            if (!clear.pending) setConfirmClear(false);
          },
          footer: h(
            Fragment,
            null,
            h(Button, { variant: "outline", disabled: clear.pending, "data-modal-autofocus": "", onClick: () => setConfirmClear(false) }, uiText("取消", "Cancel")),
            h(Button, { variant: "primary", disabled: clear.pending, onClick: () => void clear.run(async () => {
              await request(`/projects/${encodeURIComponent(workspaceId)}/assistant/native`, "DELETE");
              setRevision((value) => value + 1);
              setConfirmClear(false);
            }) }, uiText("清空对话", "Clear chat"))
          )
        }, h(ErrorMessage, null, clear.error))
      );
    }
    function ProjectAssistantHeader({ onClose, onClear }) {
      useUiLocale();
      const [menuOpen, setMenuOpen] = useState(false);
      return h(
        "header",
        { className: "workpai-task-ask-header" },
        h("strong", null, uiText("项目助手", "Project assistant")),
        h(Menu, {
          open: menuOpen,
          align: "end",
          portal: true,
          autoFocus: true,
          items: [{ id: "clear", label: uiText("清空对话", "Clear chat"), danger: true, icon: h(IconTrashOutlineRegular, { "aria-hidden": true }) }],
          onClose: () => setMenuOpen(false),
          onSelect: () => {
            setMenuOpen(false);
            onClear();
          },
          anchor: h(
            "button",
            {
              type: "button",
              className: "workpai-session-workers-trigger",
              "aria-label": uiText("项目助手菜单", "Project assistant menu"),
              "aria-haspopup": "menu",
              "aria-expanded": menuOpen,
              onClick: () => setMenuOpen(!menuOpen)
            },
            h(IconEllipsisOutlineRegular, { size: 16, "aria-hidden": true })
          )
        }),
        h(
          "button",
          { type: "button", className: "workpai-session-workers-trigger", "aria-label": uiText("收起项目助手侧栏", "Collapse project assistant sidebar"), onClick: onClose },
          h(IconCloseOutlineRegular, { size: 16, "aria-hidden": true })
        )
      );
    }
    function hasProjectBoard(project) {
      return Boolean(project?.workspaceId && !project.standalone);
    }
    function scopeTaskView(slots, name) {
      return wrapSlotEntries(slots, name, (_options, original) => function ScopedTaskView(props) {
        const project = useContext(DirectProjectContext);
        const global = isGlobalChat(useContext(MainChatSessionContext));
        const views = props.useConversationViews((value) => value);
        const visible = hasProjectBoard(project) ? views : views.filter((view) => view.id !== projectTaskView && (view.id !== memoryView || project?.workspaceId || global));
        return h(original, { ...props, useConversationViews: (select) => select(visible) });
      });
    }
    function registerProjectChatLayout(ctx, jumpToTask, projectTrials, openProjectSource) {
      const assistantPanel = createSnapshotStore(false);
      const closeAssistant = () => assistantPanel.set(false);
      const openAssistant = () => assistantPanel.set(true);
      const workspaces = ctx.workspaces.list;
      const subscribeWorkspaces = (listener) => workspaces.subscribe(listener);
      const getWorkspaces = () => workspaces.getSnapshot();
      function GlobalConversation({ id, children }) {
        const [state, setState] = useState();
        useEffect(() => {
          let controller;
          let input;
          let unsubscribe;
          let composer;
          let timer;
          function composerState() {
            const value = input?.getSnapshot();
            return value?.phase === "plain" && !value.draft && !value.attachmentIds.length && !value.occurrences.length && !value.queue.length ? "idle" : "busy";
          }
          async function refresh() {
            clearTimeout(timer);
            controller?.abort();
            controller = new AbortController();
            const { signal } = controller;
            try {
              if (!input) {
                const scope = ctx.sessions.scope(id);
                input = scope && ctx.conversation.input.for(scope).state;
                unsubscribe = input?.subscribe(() => {
                  if (composerState() !== composer) void refresh();
                });
              }
              composer = composerState();
              const response = await fetch("/api/global-router/status", {
                method: "POST",
                signal,
                headers: { "x-workpai-marina": id, "x-workpai-composer": composer }
              });
              if (!response.ok) return;
              const result = await response.json();
              if (signal.aborted) return;
              setState(result);
              if (!result.pending && result.sessionId !== id) {
                ctx.uiWorkspace.openSession(result.sessionId);
              }
            } catch {
            } finally {
              if (!signal.aborted) timer = setTimeout(refresh, 1e3);
            }
          }
          void refresh();
          return () => {
            unsubscribe?.();
            controller.abort();
            clearTimeout(timer);
          };
        }, [id]);
        async function followProjectLink(event) {
          const link = event.target.closest?.("a[href]")?.getAttribute("href");
          if (!link?.startsWith("workpai://session/")) return;
          event.preventDefault();
          event.stopPropagation();
          try {
            const response = await fetch("/api/global-router/project-source", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ sessionId: id, link })
            });
            if (!response.ok) throw new Error();
            const source = await response.json();
            if (ctx.sidebarRight.mounted.getSnapshot() !== id) return;
            closeAssistant();
            await openProjectSource(source);
          } catch {
            ctx.get("contextMenus")?.notify(uiText("暂时无法打开该项目会话，请重新查询。", "This project chat is unavailable. Ask Marina to check again."));
          }
        }
        const historic = state && state.sessionId !== id;
        const pending = state?.pending && !historic;
        return h(
          MainChatSessionContext.Provider,
          { value: id },
          h(
            "div",
            {
              className: "workpai-global-conversation",
              onClickCapture: followProjectLink,
              "data-workpai-main-chat": "",
              "data-workpai-global-bubbles": "",
              "data-read-only": historic || pending ? "" : void 0,
              style: { "--workpai-assistant-name": JSON.stringify(window.workPaiGlobalRouterName) }
            },
            historic && h(
              "div",
              { className: "workpai-global-history-banner" },
              h("span", null, uiText("与 Marina 的早期对话 · 只读", "Earlier chat with Marina · Read-only")),
              h(Button, { variant: "outline", size: "sm", disabled: !state || state.pending, onClick: () => {
                ctx.uiWorkspace.openSession(state.sessionId);
              } }, uiText("返回 Marina", "Back to Marina"))
            ),
            pending && h("p", { className: "workpai-global-history-banner", role: "status" }, uiText("正在切换 Marina 的聊天上下文…", "Switching Marina’s chat context…")),
            children
          )
        );
      }
      function ChatFrame({ children }) {
        if (useContext(DirectProjectContext)) return h("div", {
          className: "workpai-session-worker-frame",
          "data-workpai-direct-chat": ""
        }, children);
        const sessionId = ctx.sidebarRight.mounted.getSnapshot();
        return isGlobalChat(sessionId) ? h(GlobalConversation, { key: sessionId, id: sessionId }, children) : children;
      }
      const disposeLayout = wrapSlotEntries(ctx.slots, "main.conversation", (_options, original) => {
        return function ConversationWithWorkers(props) {
          const id = props.sessionId;
          const { data, loaded, error } = useConversationSnapshot(id && !isGlobalChat(id) ? id : void 0);
          const root = useRef(null);
          const [width, setWidth] = useState(0);
          const [preferredWidth, setPreferredWidth] = useState();
          const workspaceList = useSyncExternalStore(subscribeWorkspaces, getWorkspaces);
          const workspace = workspaceList.items.find((item) => item.sessionIds.includes(id));
          const workspaceId = workspace?.workspaceId ?? data.workspace?.id;
          const assistant = useSyncExternalStore(assistantPanel.subscribe, assistantPanel.getSnapshot);
          const pins = window.workPaiWorkspacePins ?? emptySource;
          const standalone = useSyncExternalStore(pins.subscribe, pins.getSnapshot)?.standaloneIds.has(workspaceId);
          const archived = workspaceList.archivedSessionIds.includes(id);
          const assistantOpen = Boolean(workspaceId && !standalone && !archived && assistant);
          useUiLocale();
          const archiveHint = archived ? uiText(
            "会话已归档，仅供查看。取消归档后可继续聊天。",
            "This chat is archived. Unarchive it to continue."
          ) : void 0;
          const openPane = assistantOpen;
          const collapseAssistant = useCallback(() => {
            closeAssistant();
            requestAnimationFrame(() => root.current?.querySelector("[data-project-assistant-toggle]")?.focus({ preventScroll: true }));
          }, []);
          const drag = useRef(null);
          const minPane = 288;
          const minMain = 320;
          const drawer = width < minPane + minMain + 1;
          const maxPane = Math.max(minPane, width - minMain - 1);
          const clamp = (value) => Math.round(Math.min(maxPane, Math.max(minPane, value)));
          const paneWidth = clamp(preferredWidth ?? Math.min(830, width * 0.44));
          useLayoutEffect(() => {
            const element = root.current;
            if (!element) return;
            const updateSize = () => setWidth(element.clientWidth);
            const observer = new ResizeObserver(updateSize);
            observer.observe(element);
            updateSize();
            return () => observer.disconnect();
          }, []);
          useLayoutEffect(() => {
            if (!openPane || drawer) drag.current = null;
          }, [openPane, drawer]);
          function onDrag(event) {
            const start = drag.current;
            if (start?.id === event.pointerId) setPreferredWidth(clamp(start.width + start.x - event.clientX));
          }
          function endDrag(event) {
            if (drag.current?.id === event.pointerId) {
              if (event.type === "pointerup") onDrag(event);
              drag.current = null;
              event.currentTarget.removeAttribute("data-dragging");
            }
          }
          const workerId = data.projectWorkerId;
          const chat = data.claudeSession ? workerId ? h(DirectProjectConversation, {
            key: id,
            sessions: ctx.sessions,
            conversation: ctx.conversation,
            uiConversation: ctx.uiConversation,
            MainPanel: original,
            props,
            sessionId: id,
            workerId,
            projectTrials,
            assistant: {
              standalone,
              archived,
              assistantOpen,
              openAssistant,
              closeAssistant: collapseAssistant,
              workspaceId,
              workspaceTitle: standalone ? (ctx.sessions.list.getSnapshot().byId[id] as { title?: string } | undefined)?.title
                : (data.workspace as { title?: string } | undefined)?.title ?? workspace?.title
            }
          }) : h("p", { role: "alert", className: "workpai-worker-notice" }, uiText("项目工作区当前不可用。", "Project workspace unavailable.")) : h(original, id && !isGlobalChat(id) && !loaded ? {
            ...props,
            renderFactorySlot(name, ...args) {
              if (name !== "conversation.content") return props.renderFactorySlot(name, ...args);
              return error ? h(
                "div",
                { className: "workpai-worker-notice", role: "alert" },
                error,
                h(Button, { onClick: () => void refreshConversationSnapshot(id) }, uiText("重试", "Retry"))
              ) : null;
            }
          } : props);
          const mainChat = isGlobalChat(id) ? h(MainChatSessionContext.Provider, { value: id }, chat) : chat;
          return h(
            "div",
            {
              ref: root,
              className: "workpai-conversation-layout",
              "data-workpai-conversation-layout": "",
              "data-worker-pane": openPane ? drawer ? "drawer" : "split" : void 0,
              style: openPane && !drawer ? { "--workpai-worker-width": `${paneWidth}px` } : void 0
            },
            h("div", {
              className: "workpai-conversation-main",
              inert: openPane && drawer ? "" : void 0,
              style: archived ? { "--workpai-archive-hint": JSON.stringify(archiveHint) } : void 0,
              "aria-description": archiveHint
            }, mainChat),
            openPane && !drawer && h("div", {
              className: "workpai-worker-divider",
              role: "separator",
              tabIndex: 0,
              "aria-orientation": "vertical",
              "aria-label": uiText("调整主会话与项目助手侧栏宽度", "Resize chat and project assistant panes"),
              "aria-valuemin": minPane,
              "aria-valuemax": maxPane,
              "aria-valuenow": paneWidth,
              onPointerDown(event) {
                if (event.button !== 0 || drag.current) return;
                event.preventDefault();
                event.currentTarget.setPointerCapture(event.pointerId);
                drag.current = { id: event.pointerId, x: event.clientX, width: paneWidth };
                event.currentTarget.setAttribute("data-dragging", "");
              },
              onPointerMove: onDrag,
              onPointerUp: endDrag,
              onPointerCancel: endDrag,
              onLostPointerCapture: endDrag,
              onKeyDown(event) {
                const next = { ArrowLeft: paneWidth + 24, ArrowRight: paneWidth - 24, Home: maxPane, End: minPane };
                if (!Object.hasOwn(next, event.key)) return;
                event.preventDefault();
                setPreferredWidth(clamp(next[event.key]));
              }
            }),
            assistantOpen && h(ProjectAssistant, {
              key: `assistant:${workspaceId}`,
              workspaceId,
              sessions: ctx.sessions,
              SessionProvider: props.SessionProvider,
              renderFactorySlot: props.renderFactorySlot,
              onClose: collapseAssistant,
              drawer,
              locate: (taskId) => {
                if (drawer) closeAssistant();
                if (id) void jumpToTask(id, taskId);
              }
            })
          );
        };
      });
      function removeOldTabs() {
        const id = ctx.sidebarRight.mounted.getSnapshot();
        for (const tab of ctx.sidebarRight.openTabs.getSnapshot()) {
          if (tab.sessionId === id && tab.kind === legacyMembersTabKind) ctx.sidebarRight.close(tab.tabId);
        }
      }
      const stopTabs = ctx.sidebarRight.openTabs.subscribe(removeOldTabs);
      const stopMounted = ctx.sidebarRight.mounted.subscribe(removeOldTabs);
      removeOldTabs();
      const disposeFrame = ctx.slots.inject("conversation.hero.frame", () => ctx.slots.register({
        name: "conversation.hero.frame",
        id: "workpai-chat-frame",
        order: 100
      }, ChatFrame));
      return () => {
        disposeFrame();
        stopMounted();
        stopTabs();
        disposeLayout();
      };
    }
    function mount(ctx, {
      PermissionControl,
      catalog,
      installComposerMenu,
      ConnectorPanel,
      registerConnectorReferences,
      MemoryPage,
      GlobalMemoryPage,
      MemoryStatusMonitor,
      MemoryTabStatus,
      MemoryToggle,
      MemorySettings,
      MemorySettingsBoundary,
      ProjectManagementToggle,
      ProjectTaskBoard,
      WechatSettings,
      About,
      Startup,
      registerUpdatePrompt,
      DiagnosticsSettings
    }) {
      function WorkerPermission({ locked }) {
        const project = useContext(DirectProjectContext);
        const { data } = useConversationSnapshot(project?.sessionId);
        if (!project || !data.projectWorker) return null;
        const { id, access } = data.projectWorker as { id: string; access: string };
        return h(
          "div",
          { className: "workpai-workspace-controls" },
          h(WorkerPermissionControl, {
            key: project.sessionId,
            sessionId: project.sessionId,
            workerId: id,
            access,
            disabled: locked
          }),
          project.workspaceId && h(MemoryToggle, { key: project.sessionId, sessionId: project.sessionId, workspaceId: project.workspaceId }),
          hasProjectBoard(project) && h(ProjectManagementToggle, {
            key: "management:" + project.sessionId,
            sessionId: project.sessionId,
            workspaceId: project.workspaceId
          })
        );
      }
      let memoryJump;
      async function openMemorySource({ conversationId, messageId }, { sessionId, anchor, context }: {
        sessionId?: string; anchor?: { seq?: number; turn?: string }; context?: unknown;
      } = {}) {
        memoryJump?.abort();
        historicalMemorySource.set(null);
        const controller = new AbortController();
        memoryJump = controller;
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5e3)]);
        const current = String(ctx.sidebarRight.mounted.getSnapshot());
        if (current !== conversationId) ctx.uiWorkspace.openSession(conversationId);
        const selector = `[data-project-session="${CSS.escape(conversationId)}"]`;
        const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
        let root = document.querySelector(selector);
        while (!root) {
          signal.throwIfAborted();
          await frame();
          root = document.querySelector(selector);
        }
        const tab = root.querySelector("[data-conversation-content]")?.parentElement.closest("[data-phase]")?.querySelector<HTMLElement>('[data-conversation-tabs] > [role="tab"]');
        if (tab?.getAttribute("aria-selected") === "false") tab.click();
        if (!Number.isSafeInteger(anchor?.seq)) {
          if (context) historicalMemorySource.set({ conversationId, messageId, context });
          return;
        }
        await ctx.sessions.using(sessionId, { source: "controllerOperation", signal }, async (reference) => {
          const { session } = await reference.ready;
          await session.loadThrough(anchor.seq);
        });
        const targetSelector = `[data-chat-turn="${anchor.turn}"]`;
        let target;
        do {
          signal.throwIfAborted();
          if (!root.isConnected) return;
          target = root.querySelector(targetSelector);
          if (!target) await frame();
        } while (!target);
        target.tabIndex = -1;
        target.focus({ preventScroll: true });
        target.scrollIntoView({ block: "center" });
      }
      function WorkspaceMemoryView() {
        const project = useContext(DirectProjectContext);
        const global = useContext(MainChatSessionContext);
        if (isGlobalChat(global)) return h(GlobalMemoryPage, { key: global });
        return project?.workspaceId && h(MemoryPage, {
          key: project.sessionId,
          sessionId: project.sessionId,
          workspaceId: project.workspaceId,
          standalone: project.standalone,
          openSource: openMemorySource
        });
      }
      function WorkspaceTaskBoard() {
        const project = useContext(DirectProjectContext);
        return hasProjectBoard(project) && h(ProjectTaskBoard, {
          key: project.sessionId,
          sessionId: project.sessionId,
          workspaceId: project.workspaceId,
          title: project.workspaceTitle,
          async openSource(source) {
            const reply = await fetch("/api/workpai-memory/locate", {
              method: "POST",
              headers: { "content-type": "application/json", "x-workpai-memory": "1" },
              body: JSON.stringify({ sessionId: project.sessionId, source })
            });
            const result = await reply.json();
            if (!reply.ok) throw new Error(result.error || uiText("暂时无法打开来源。", "Could not open source."));
            await openMemorySource(source, result);
          }
        });
      }
      function WorkspaceMemoryTabStatus() {
        const project = useContext(DirectProjectContext);
        return project?.workspaceId && h(MemoryTabStatus, { sessionId: project.sessionId, workspaceId: project.workspaceId });
      }
      function WorkerPermissionControl({ sessionId, workerId, access, disabled }) {
        useUiLocale();
        const { pending, error, run } = useAction();
        const basePath = `/conversations/${encodeURIComponent(sessionId)}`;
        return h(
          "div",
          { className: "workpai-worker-permission" },
          h(ErrorMessage, null, error),
          h(PermissionControl, {
            label: uiText("Worker 权限", "Worker permissions"),
            access,
            disabled: disabled || pending,
            onSelect(next) {
              // Re-selecting this chat's current permission can change the default for new chats.
              void run(() => update(`${basePath}/${encodeURIComponent(workerId)}`, "PATCH", { access: next }, sessionId));
            }
          })
        );
      }
      let taskJump;
      async function jumpToTask(sessionId, taskId) {
        taskJump?.abort();
        const controller = new AbortController();
        taskJump = controller;
        const { signal } = controller;
        const direct = document.querySelector<HTMLElement>(`[data-project-session="${CSS.escape(sessionId)}"]`);
        const content = direct?.querySelector("[data-conversation-content]");
        if (!content) return;
        const chatTab = content.parentElement.closest("[data-phase]")?.querySelector<HTMLElement>('[data-conversation-tabs] > [role="tab"]');
        if (chatTab?.getAttribute("aria-selected") === "false") chatTab.click();
        const selector = `.workpai-worker-task-card[data-worker-task-id="${CSS.escape(taskId)}"][data-worker-session-id="${CSS.escape(sessionId)}"]`;
        function visibleTarget() {
          return [...content.querySelectorAll<HTMLElement>(selector)].find((node) => node.getClientRects().length && !node.closest("[hidden], [data-turn-process-hidden]"));
        }
        try {
          if (!visibleTarget()) {
            await new Promise((resolve) => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve)));
            if (!visibleTarget()) {
              const workerId = conversationStores.get(sessionId)?.getSnapshot().data.projectWorkerId;
              const { anchor } = await request(
                `/conversations/${encodeURIComponent(sessionId)}/workers/${encodeURIComponent(workerId)}/native`,
                "POST",
                { taskId },
                signal
              );
              const seq = anchor?.seq;
              if (Number.isSafeInteger(seq)) {
                await ctx.sessions.using(direct.dataset.claudeSession, { source: "controllerOperation", signal }, async (reference) => {
                  const { session } = await reference.ready;
                  await session.loadThrough(seq);
                });
              }
              signal.throwIfAborted();
              await new Promise((resolve) => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve)));
            }
          }
          if (signal.aborted || String(ctx.sidebarRight.mounted.getSnapshot()) !== sessionId) return;
          const target = visibleTarget();
          const scroll = target?.closest("[data-conversation-scroll]");
          if (!scroll) throw new Error(uiText("当前对话中找不到任务卡片。", "Task card not found in this chat."));
          const focus = target.querySelector("summary") ?? target;
          focus.tabIndex = -1;
          focus.focus({ preventScroll: true });
          scroll.scrollTop += target.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 16;
          target.getAnimations().forEach((animation2) => {
            if (animation2.id === "workpai-task-jump") animation2.cancel();
          });
          const accent = getComputedStyle(target).getPropertyValue("--dsw-alias-state-business-primary");
          const animation = target.animate(
            [{ outline: `2px solid ${accent}` }, { outline: "2px solid transparent" }],
            { duration: 1500, easing: matchMedia("(prefers-reduced-motion: reduce)").matches ? "steps(1, end)" : "ease-out" }
          );
          animation.id = "workpai-task-jump";
        } catch (error) {
          if (!signal.aborted) throw error;
        }
      }
      const composerSlot = "conversation.composer";
      const subscribeComposer = (listener) => ctx.slots.subscribe(composerSlot, listener);
      const getNativeQuestion = () => ctx.slots.entriesOfSlot(composerSlot).find((entry) => entry.locale === "question" && entry.children?.["conversation.plan-review.actions"])?.component;
      const subscribeLocale = (listener) => ctx.locale.subscribe(listener);
      const getLocale = () => ctx.locale.getSnapshot();
      const translateQuestion = ctx.locale.bind("question");
      function WorkerQuestionCard({ question, sessionId }) {
        const NativeQuestion = useSyncExternalStore(subscribeComposer, getNativeQuestion);
        useSyncExternalStore(subscribeLocale, getLocale);
        return h(WorkerQuestionForm, { question, sessionId, NativeQuestion, t: translateQuestion });
      }
      const projectTrials = /* @__PURE__ */ new Map();
      const disposeChatLayout = registerProjectChatLayout(ctx, jumpToTask, projectTrials, openMemorySource);
      function trialWorkspace(workspaces) {
        const byPath = new Map(workspaces.map((workspace) => [workspace.path, workspace]));
        const { byId, ids } = ctx.sessions.list.getSnapshot();
        const sessionRows = Object.values(byId) as { retainedBy?: { mainView?: boolean }; cwd?: string; parentId?: string; updatedAt?: number }[];
        const current = sessionRows.find((row) => row.retainedBy?.mainView && row.cwd && byPath.has(row.cwd));
        let recent;
        for (const id of ids) {
          const row = byId[id] as { parentId?: string; cwd?: string; updatedAt?: number } | undefined;
          if (row?.parentId || !byPath.has(row?.cwd)) continue;
          if (!recent || row.updatedAt > recent.updatedAt) recent = row;
        }
        return byPath.get(current?.cwd) ?? byPath.get(recent?.cwd) ?? workspaces[0];
      }
      function startTrial(workspaces, reference) {
        const prepare = (sessionId) => {
          projectTrials.clear();
          projectTrials.set(sessionId, reference);
        };
        const pins = window.workPaiWorkspacePins;
        const target = workspaces.length ? trialWorkspace(workspaces) : void 0;
        if (pins && (!target || pins.getSnapshot().standaloneIds.has(target.id))) return pins.newChat(void 0, prepare);
        if (!target) throw new Error(uiText("请先在侧栏添加一个项目文件夹，再试用。", "Add a project folder in the sidebar first."));
        return ctx.uiWorkspace.openWorkspace(target.id, prepare);
      }
      const compactWorker = {
        name: "compact",
        ui: { kind: "action", run: ({ sessionId }) => {
          void ctx.sessions.binding(sessionId)?.session.prompt([{ type: "text", text: "/compact" }], "queue");
        } }
      };
      const disposers = [
        registerUpdatePrompt(ctx),
        registerConnectorReferences(ctx.inputTriggers),
        registerSkillTrials(ctx.inputTriggers),
        registerKnowledgePicker(ctx.inputTriggers),
        installComposerMenu(ctx, KnowledgeBookIcon),
        ctx.slots.inject("settings.general.item", () => ctx.slots.register({
          name: "settings.general.item",
          id: "workpai-startup",
          order: 90
        }, () => h(Startup, { ctx }))),
        ctx.slots.inject("settings.section", () => ctx.slots.register({
          name: "settings.section",
          id: "workpai-about",
          order: 2e3,
          label: () => ctx.locale.resolveText({ zh: "关于", en: "About" })
        }, () => h(About, { ctx }))),
        ...Object.keys(settingsGlyphs).map((id) => registerSettingsIcon(ctx, id)),
        ctx.slots.inject("settings.section", () => ctx.slots.register({
          name: "settings.section",
          id: "workpai-memory-settings",
          order: 40,
          label: () => uiText("记忆", "Memory")
        }, () => h(MemorySettingsBoundary, null, h(MemorySettings, { ctx })))),
        ctx.slots.inject("settings.section", () => ctx.slots.register({
          name: "settings.section",
          id: "workpai-robots",
          order: 65,
          label: () => uiText("机器人", "Bots")
        }, WechatSettings)),
        ctx.slots.inject("settings.section", () => ctx.slots.register({
          name: "settings.section",
          id: "workpai-diagnostics",
          order: 990,
          label: () => uiText("诊断", "Diagnostics")
        }, DiagnosticsSettings)),
        // Project sessions already have the DSH catalog entry. Embedded subagents have no host catalog.
        ctx.commandUi.decorate({ ...compactWorker, available: ({ sessionId }) => isClaudeSession(sessionId) }),
        ctx.commandUi.register({
          name: "init-project",
          label: () => uiText("初始化项目约定", "Initialize project instructions"),
          description: () => uiText("检查项目并生成可审阅的约定和架构说明", "Review the project and draft instructions and architecture notes for approval"),
          icon: IconChecklistOutlineRegular,
          available: ({ sessionId }) => isClaudeSession(sessionId),
          ui: { kind: "action", run: ({ sessionId }) => {
            void ctx.sessions.binding(sessionId)?.session.prompt([{ type: "text", text: "/init-project" }], "queue");
          } }
        }),
        installWorkerCompactionTimer(ctx.slots),
        installWorkerCompactionGrouping(ctx.uiConversation.events),
        installAssistantInspection(ctx),
        installWorkerSessionStatistics(ctx.slots),
        installWorkerViews(ctx, MemoryStatusMonitor),
        scopeTaskView(ctx.slots, "conversation.session.header"),
        scopeTaskView(ctx.slots, "conversation.session"),
        ctx.slots.inject("conversation.view", () => ctx.slots.register({
          name: "conversation.view",
          id: projectTaskView,
          label: () => uiText("任务", "Tasks"),
          order: 12
        }, WorkspaceTaskBoard)),
        ctx.slots.inject("conversation.view", () => ctx.slots.register({
          name: "conversation.view",
          id: memoryView,
          label: () => uiText("记忆", "Memory"),
          order: 11
        }, WorkspaceMemoryView)),
        ctx.slots.inject("workpai.memory.tab-status", () => ctx.slots.register({
          name: "workpai.memory.tab-status",
          id: memoryView
        }, WorkspaceMemoryTabStatus)),
        installWorkerChatNodes(ctx.slots),
        installChatFlow(ctx.slots),
        ctx.uiConversation.events.register(workerTaskDefinition),
        ctx.uiConversation.events.register(taskReferenceDefinition),
        ctx.slots.inject("conversation.chat.node", () => ctx.slots.register({
          name: "conversation.chat.node",
          key: taskReferenceKind
        }, TaskQuestionReferences)),
        ctx.slots.inject("conversation.chat.node", () => ctx.slots.register({
          name: "conversation.chat.node",
          key: taskNodeKind,
          inject: () => ({ jumpToTask, WorkerQuestionCard })
        }, WorkerTaskCard)),
        ctx.slots.inject("tool.call.toolview", () => ctx.slots.register({
          name: "tool.call.toolview",
          key: "subagent_workpai",
          inject: (sessionId) => ({
            source: ctx.sessions.binding(sessionId)?.session.projections.faceOf("workPaiWorkerSubagents") ?? emptySource
          })
        }, WorkerSubagent)),
        ctx.slots.inject("tool.call.toolview", () => ctx.slots.register({
          name: "tool.call.toolview",
          key: "mcp__workpai_desktop__capture_window"
        }, ToolImageResult)),
        ctx.slots.inject("tool.call.toolview", () => ctx.slots.register({
          name: "tool.call.toolview",
          key: "mcp__workpai_browser__check_local_page"
        }, (props) => h(ToolImageResult, { ...props, emptyTitle: uiText("本地网页检查", "Local page check"), hideSuccessfulDetails: true }))),
        ...["mcp__workpai_sidebar_browser__capture_screenshot", "browser_capture_screenshot"].map((key) => ctx.slots.inject("tool.call.toolview", () => ctx.slots.register(
          { name: "tool.call.toolview", key },
          (props) => h(ToolImageResult, { ...props, emptyTitle: uiText("截取右侧网页", "Capture sidebar page"), hideSuccessfulDetails: true })
        ))),
        ctx.slots.inject("tool.call.toolview", () => ctx.slots.register({
          name: "tool.call.toolview",
          key: "mcp__workpai_playwright__check_site"
        }, (props) => h(ToolImageResult, { ...props, emptyTitle: uiText("后台网页验收", "Background website check"), hideSuccessfulDetails: true }))),
        ctx.slots.inject("tool.call.toolview", () => ctx.slots.register({
          name: "tool.call.toolview",
          key: "mcp__workpai_playwright__capture_test_window"
        }, (props) => h(ToolImageResult, { ...props, emptyTitle: uiText("截取测试窗口", "Test window capture"), hideSuccessfulDetails: true }))),
        ctx.slots.inject("tool.call.toolview", () => ctx.slots.register({
          name: "tool.call.toolview",
          key: "mcp__workpai_playwright__check_test_window"
        }, (props) => h(ToolImageResult, { ...props, emptyTitle: uiText("测试窗口验收", "Test window check") }))),
        ctx.slots.inject("tool.call.toolview", () => ctx.slots.register({
          name: "tool.call.toolview",
          key: "mcp__workpai_playwright__operate_window"
        }, (props) => h(ToolImageResult, { ...props, emptyTitle: uiText("窗口操作", "Window operation") }))),
        ...["mcp__workpai_playwright__present_screenshots", "browser_present_screenshots"].map((key) => ctx.slots.inject("tool.call.toolview", () => ctx.slots.register(
          { name: "tool.call.toolview", key },
          (props) => h(ToolImageResult, { ...props, emptyTitle: uiText("选取回复配图", "Select reply images") })
        ))),
        ctx.slots.inject("main", () => ctx.slots.register({
          name: "main",
          key: marketPanelId,
          inject: () => ({ startTrial, catalog })
        }, SkillMarket)),
        ctx.slots.inject("sidebar.panellist", () => ctx.slots.register({
          name: "sidebar.panellist",
          id: marketPanelId,
          order: 21,
          label: () => uiText("技能", "Skills")
        }, ({ size }) => h(IconCordisPluginOutlineRegular, { size }))),
        ctx.slots.inject("main", () => ctx.slots.register({
          name: "main",
          key: "connectors",
          inject: () => ({ startTrial, catalog })
        }, ConnectorPanel)),
        ctx.slots.inject("sidebar.panellist", () => ctx.slots.register({
          name: "sidebar.panellist",
          id: "connectors",
          order: 21.5,
          label: () => uiText("连接器", "Connectors")
        }, ({ size }) => h(IconLinkOutlineRegular, { size }))),
        ctx.slots.inject("main", () => ctx.slots.register({
          name: "main",
          key: knowledgePanelId,
          inject: () => ({ workspaces: ctx.workspaces, sessions: ctx.sessions })
        }, KnowledgePage)),
        ctx.slots.inject("sidebar.panellist", () => ctx.slots.register({
          name: "sidebar.panellist",
          id: knowledgePanelId,
          order: 22,
          label: () => uiText("知识库", "Knowledge base")
        }, KnowledgeBookIcon)),
        ctx.slots.inject("conversation.input.permission", () => ctx.slots.register({
          name: "conversation.input.permission",
          inject: (sessionId) => ({ sessionId })
        }, WorkerPermission)),
        ctx.slots.inject("workpai.worktree.changes-action", () => ctx.slots.register({
          name: "workpai.worktree.changes-action",
          id: "workpai-worktree-review"
        }, WorktreeReviewButton)),
        ctx.slots.inject("conversation.input.dock", () => ctx.slots.register({
          name: "conversation.input.dock",
          id: "worker-session-controls",
          order: 20
        }, function WorkerInputControls() {
          return useContext(WorkerControlsContext);
        })),
        ctx.slots.inject("conversation.input.dock", () => ctx.slots.register({
          name: "conversation.input.dock",
          id: "worker-subagent-count",
          order: 10
        }, WorkerSubagentCount)),
        ctx.slots.inject("conversation.input.dock", () => ctx.slots.register({
          name: "conversation.input.dock",
          id: "worker-interactions",
          order: 25,
          inject: (sessionId) => ({ sessionId, WorkerQuestionCard })
        }, GroupWorkerInteractions)),
        disposeChatLayout
      ];
      return () => {
        memoryJump?.abort();
        taskJump?.abort();
        for (const dispose of disposers.reverse()) dispose();
      };
    }
    return { mount, workerTaskDefinition, groupRouterTurnRows, installAssistantInspection, WorkerApprovalCard, WorkerSubagent, DirectProjectContext };
  }

export { createViews };
