import React, { useEffect, useMemo, useState } from 'react';
import { useEditor, EditorContent } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import Collaboration from '@tiptap/extension-collaboration';
import { CollaborationCursorCustom } from '@/extensions/collaborationCursor';
import Placeholder from '@tiptap/extension-placeholder';
import Highlight from '@tiptap/extension-highlight';
import TaskItem from '@tiptap/extension-task-item';
import TaskList from '@tiptap/extension-task-list';
import TextAlign from '@tiptap/extension-text-align';
import Underline from '@tiptap/extension-underline';
import { useCollaboration } from '@/hooks/useCollaboration';
import { useWorkspaceStore } from '@/stores/workspaceStore';
import { useAuth } from '@/lib/auth/AuthContext';
import { EditorToolbar } from './EditorToolbar';
import { ActiveUsers } from './ActiveUsers';
import { HistoryPanel } from './history/HistoryPanel';
import { CommentMark } from '@/extensions/commentMark';
import { CommentSidebar } from './comments/CommentSidebar';
import { AddCommentButton } from './comments/AddCommentButton';
import { useCommentStore } from '@/stores/commentStore';

export function FileEditor() {
  const { activeFile, activeFolder, loadContributors, loadFileActivity } = useWorkspaceStore();
  const { user } = useAuth();

  const { ydoc, awareness, status, connectedUsers, userColor, permissionError } = useCollaboration({
    fileId: activeFile?.id ?? null,
    userName: user?.displayName ?? 'Anonymous',
  });

  // Load contributors on file change
  useEffect(() => {
    if (activeFile?.id) {
      void loadContributors(activeFile.id);
    }
  }, [activeFile?.id, loadContributors]);

  const editor = useEditor(
    {
      extensions: [
        StarterKit.configure({
          undoRedo: false, // Yjs handles undo/redo via Collaboration extension
        }),
        Collaboration.configure({
          document: ydoc,
        }),
        CollaborationCursorCustom.configure({
          awareness,
          user: {
            name: user?.displayName ?? 'Anonymous',
            color: userColor,
          },
        }),
        Placeholder.configure({
          placeholder: 'Start writing…',
        }),
        Highlight.configure({ multicolor: true }),
        TaskList,
        TaskItem.configure({ nested: true }),
        TextAlign.configure({ types: ['heading', 'paragraph'] }),
        Underline,
        CommentMark,
      ],
      editorProps: {
        attributes: {
          class: 'focus:outline-none min-h-[calc(100vh-8rem)]',
        },
      },
    },
    [activeFile?.id],
  );

  const isReadOnly = activeFolder?.role === 'viewer';

  const [historyOpen, setHistoryOpen] = useState(false);
  const { sidebarOpen: commentSidebarOpen, toggleSidebar: toggleCommentSidebar } = useCommentStore();

  useEffect(() => {
    if (editor && isReadOnly) {
      editor.setEditable(false);
    } else if (editor) {
      editor.setEditable(true);
    }
  }, [editor, isReadOnly]);

  if (!activeFile) return null;

  return (
    <div className="flex flex-col h-full relative">
      {/* Top bar */}
      <div className="flex items-center gap-3 px-4 py-2 border-b border-border bg-surface-1">
        <div className="flex-1 min-w-0">
          <h2 className="text-sm font-medium text-text-primary truncate">{activeFile.name}</h2>
          {activeFile.editorName && (
            <p className="text-[11px] text-text-muted">
              Last edited by {activeFile.editorName}
            </p>
          )}
        </div>

        <ActiveUsers users={connectedUsers} />

        <ConnectionIndicator status={status} />

        {/* History button — always visible regardless of role */}
        <button
          onClick={() => setHistoryOpen((v) => !v)}
          title="Document History"
          className={`w-7 h-7 flex items-center justify-center rounded-lg transition-colors ${
            historyOpen
              ? 'bg-accent text-white'
              : 'text-text-muted hover:text-text-primary hover:bg-surface-3'
          }`}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <circle cx="12" cy="12" r="10" />
            <polyline points="12 6 12 12 16 14" />
          </svg>
        </button>

        {/* Comments button — always visible regardless of role */}
        <button
          onClick={toggleCommentSidebar}
          title="Comments"
          className={`w-7 h-7 flex items-center justify-center rounded-lg transition-colors ${
            commentSidebarOpen
              ? 'bg-accent text-white'
              : 'text-text-muted hover:text-text-primary hover:bg-surface-3'
          }`}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
          </svg>
        </button>

        {isReadOnly && (
          <span className="text-[10px] px-2 py-0.5 rounded-full bg-yellow-500/20 text-yellow-400 font-medium">
            Read-only
          </span>
        )}
      </div>

      {/* Toolbar */}
      {editor && !isReadOnly && (
        <EditorToolbar editor={editor} onHistory={() => setHistoryOpen(true)} onComments={toggleCommentSidebar} />
      )}

      {/* Permission error banner */}
      {permissionError && (
        <div className="px-4 py-2 bg-red-500/10 border-b border-red-500/20 text-red-400 text-xs font-medium">
          {permissionError}
        </div>
      )}

      {/* Editor */}
      <div className="flex-1 overflow-y-auto">
        <div className="tiptap-wrapper max-w-3xl mx-auto px-6 py-4">
          <EditorContent editor={editor} />
        </div>
      </div>

      {/* Document History panel */}
      {historyOpen && activeFile?.id && (
        <HistoryPanel
          fileId={activeFile.id}
          canWrite={!isReadOnly}
          onClose={() => setHistoryOpen(false)}
        />
      )}

      {/* Floating Add Comment button (visible on text selection) */}
      {editor && !isReadOnly && activeFile?.id && (
        <AddCommentButton editor={editor} fileId={activeFile.id} />
      )}

      {/* Comment threads sidebar */}
      {commentSidebarOpen && activeFile?.id && (
        <CommentSidebar
          fileId={activeFile.id}
          editor={editor}
          canWrite={!isReadOnly}
        />
      )}
    </div>
  );
}

function ConnectionIndicator({ status }: { status: string }) {
  const colors: Record<string, string> = {
    connected: 'bg-green-500',
    connecting: 'bg-yellow-500 animate-pulse',
    disconnected: 'bg-gray-500',
    error: 'bg-red-500',
  };

  return (
    <div className="flex items-center gap-1.5" title={`Connection: ${status}`}>
      <div className={`w-2 h-2 rounded-full ${colors[status] ?? 'bg-gray-500'}`} />
      <span className="text-[11px] text-text-muted capitalize">{status}</span>
    </div>
  );
}
