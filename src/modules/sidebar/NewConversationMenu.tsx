import { useMemo, useState } from 'react';
import { Folder, FolderOpen, Plus } from 'lucide-react';
import type { TFunction } from 'i18next';

import { ActionMenu } from '@/shared/ui';
import type { Project } from '@/shared/types';
import NewConversationFolderDialog from '@/modules/sidebar/NewConversationFolderDialog';
import { folderNameOf, projectPathOf, sortProjectsForMenu } from '@/modules/sidebar/utils/projectMenuItems';

type NewConversationMenuProps = {
  projects: Project[];
  onNewSession: (project: Project) => void;
  /** Starts a conversation in any folder (creating the project for it when needed). */
  onStartInFolder: (path: string) => Promise<void>;
  /** Button look: `compact` is the desktop icon, `touch` the larger phone one. */
  className?: string;
  t: TFunction;
};

/** The [+] of the header: a new conversation in a project that exists, or in a folder typed or browsed to. */
export default function NewConversationMenu({ projects, onNewSession, onStartInFolder, className, t }: NewConversationMenuProps) {
  const [folderDialogOpen, setFolderDialogOpen] = useState(false);
  const label = t('newConversation.label', 'New conversation');

  const items = useMemo(() => [
    {
      key: '__folder',
      label: t('newConversation.openFolder', 'Open a folder…'),
      description: t('newConversation.openFolderHint', 'Start in any folder on this machine'),
      icon: FolderOpen,
      onSelect: () => setFolderDialogOpen(true),
    },
    ...sortProjectsForMenu(projects).map((project, index) => ({
      key: project.projectId,
      label: folderNameOf(projectPathOf(project)),
      description: projectPathOf(project),
      icon: Folder,
      showDividerBefore: index === 0,
      onSelect: () => onNewSession(project),
    })),
  ], [onNewSession, projects, t]);

  return (
    <>
      <ActionMenu
        label={label}
        ariaLabel={label}
        icon={Plus}
        iconOnly
        portal
        variant="ghost"
        size="sm"
        className="flex-none"
        triggerClassName={className}
        menuClassName="max-h-[60vh] max-w-[min(360px,calc(100vw-16px))] overflow-y-auto [&_[role=menuitem]]:py-1.5 [&_[role=menuitem]_.text-xs]:break-all"
        items={items}
      />
      {folderDialogOpen && (
        <NewConversationFolderDialog onStart={onStartInFolder} onClose={() => setFolderDialogOpen(false)} t={t} />
      )}
    </>
  );
}
