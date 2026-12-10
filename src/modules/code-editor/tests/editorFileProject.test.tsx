import assert from 'node:assert/strict';

import { act, render, renderHook, screen } from '@testing-library/react';
import { test, vi } from 'vitest';

import type { CodeEditorFile, Project } from '@/shared/types';

/**
 * With split chat panes a file may belong to a project other than the
 * selected one: the editor reads and saves through the file's own project id
 * and its bar names that project.
 */

const { useEditorSidebar } = await import('@/modules/code-editor/hooks/useEditorSidebar');
const { default: CodeEditorHeader } = await import('@/modules/code-editor/CodeEditorHeader');

const PROJECT_X: Project = { projectId: 'x', displayName: 'Project X', fullPath: '/x', path: '/x' };
const PROJECT_Y: Project = { projectId: 'y', displayName: 'Project Y', fullPath: '/y', path: '/y' };

test('without a project the file belongs to the selected project, as before', () => {
  const { result } = renderHook(() => useEditorSidebar({ selectedProject: PROJECT_X, isMobile: false }));
  act(() => {
    result.current.handleFileOpen('/x/a.ts');
  });
  assert.equal(result.current.editingFile?.projectId, 'x');
  assert.equal(result.current.editingFile?.projectName, 'Project X');
});

test('an explicit project wins over the selected one', () => {
  const { result } = renderHook(() => useEditorSidebar({ selectedProject: PROJECT_X, isMobile: false }));
  act(() => {
    result.current.handleFileOpen('/y/b.ts', null, 3, PROJECT_Y);
  });
  assert.equal(result.current.editingFile?.projectId, 'y');
  assert.equal(result.current.editingFile?.projectName, 'Project Y');
  assert.equal(result.current.editingFile?.line, 3);
});

test('the same path in another project is a different file: a dirty buffer asks first', () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  const { result } = renderHook(() => useEditorSidebar({ selectedProject: PROJECT_X, isMobile: false }));
  act(() => {
    result.current.handleFileOpen('/shared/a.ts', null, null, PROJECT_X);
    result.current.handleUnsavedChangesChange(true);
  });
  let opened = true;
  act(() => {
    opened = result.current.handleFileOpen('/shared/a.ts', null, null, PROJECT_Y);
  });
  assert.equal(confirm.mock.calls.length, 1);
  assert.equal(opened, false);
  assert.equal(result.current.editingFile?.projectId, 'x');
  confirm.mockRestore();
});

test('the editor bar names the project of the open file', () => {
  const file: CodeEditorFile = { name: 'b.ts', path: '/y/b.ts', projectId: 'y', projectName: 'Project Y' };
  const noop = () => undefined;
  render(
    <CodeEditorHeader
      file={file}
      isSidebar
      isFullscreen={false}
      isMarkdownFile={false}
      isHtmlPreviewFile={false}
      markdownPreview={false}
      saving={false}
      saveSuccess={false}
      hasUnsavedChanges={false}
      onToggleMarkdownPreview={noop}
      onOpenSettings={noop}
      onDownload={noop}
      onSave={noop}
      onToggleFullscreen={noop}
      onClose={noop}
      labels={{
        showingChanges: 'Showing changes',
        copyPath: 'Copy path',
        pathCopied: 'Copied',
        editMarkdown: 'Edit',
        previewMarkdown: 'Preview',
        previewHtml: 'Preview HTML',
        settings: 'Settings',
        download: 'Download',
        save: 'Save',
        saving: 'Saving',
        saved: 'Saved',
        fullscreen: 'Fullscreen',
        exitFullscreen: 'Exit fullscreen',
        close: 'Close',
        unsavedChanges: 'Unsaved changes',
      }}
    />,
  );
  assert.ok(screen.getByText('Project Y'));
});
