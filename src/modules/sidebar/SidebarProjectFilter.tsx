import { useMemo } from 'react';
import { Check, Folder, FolderTree } from 'lucide-react';
import type { TFunction } from 'i18next';

import { ActionMenu } from '@/shared/ui';
import type { Project } from '@/shared/types';
import { folderNameOf, projectPathOf, sortProjectsForMenu } from '@/modules/sidebar/utils/projectMenuItems';

type SidebarProjectFilterProps = {
  projects: Project[];
  /** The project the conversation list is limited to; null = all projects. */
  value: string | null;
  onChange: (projectId: string | null) => void;
  t: TFunction;
};

/**
 * The dropdown beside the search icon: "All projects", then each project by its folder name with its path under it.
 * Choosing one limits the conversation list (and its search) to that project.
 */
export default function SidebarProjectFilter({ projects, value, onChange, t }: SidebarProjectFilterProps) {
  const allLabel = t('projectFilter.all', 'All projects');
  const selected = value ? projects.find((project) => project.projectId === value) : undefined;
  const label = selected ? folderNameOf(projectPathOf(selected)) : allLabel;

  const items = useMemo(() => [
    {
      key: 'all',
      label: allLabel,
      icon: value === null ? Check : FolderTree,
      onSelect: () => onChange(null),
    },
    ...sortProjectsForMenu(projects).map((project, index) => ({
      key: project.projectId,
      label: folderNameOf(projectPathOf(project)),
      description: projectPathOf(project),
      icon: value === project.projectId ? Check : Folder,
      showDividerBefore: index === 0,
      onSelect: () => onChange(project.projectId),
    })),
  ], [allLabel, onChange, projects, value]);

  return (
    <ActionMenu
      label={label}
      ariaLabel={t('projectFilter.label', 'Filter conversations by project')}
      icon={selected ? Folder : FolderTree}
      align="left"
      portal
      variant="ghost"
      size="sm"
      className="min-w-0 flex-1"
      triggerClassName="h-8 w-full min-w-0 justify-start gap-1.5 rounded-lg bg-muted/50 px-2.5 text-xs font-normal text-foreground hover:bg-muted [&>span]:min-w-0 [&>span]:flex-1 [&>span]:truncate [&>span]:text-left [&_svg]:size-3.5 [&_svg]:flex-shrink-0 [&_svg:last-child]:text-muted-foreground"
      menuClassName="max-h-[60vh] min-w-[260px] max-w-[min(360px,calc(100vw-16px))] overflow-y-auto [&_[role=menuitem]]:py-1.5 [&_[role=menuitem]_.text-xs]:break-all"
      items={items}
    />
  );
}
