import { cn } from '@/shared/utils';

/** Chips for the tags found on loaded conversations; picking one narrows the list, picking it again clears it. */
export default function SidebarTagFilter({ tags, value, onChange }: {
  tags: string[];
  value: string | null;
  onChange: (tag: string | null) => void;
}) {
  if (tags.length === 0) {
    return null;
  }
  return (
    <div role="group" aria-label="Filter by tag" className="scrollbar-hide mx-3 flex min-w-0 shrink-0 gap-1 overflow-x-auto pb-2">
      {tags.map((tag) => (
        <button
          key={tag}
          type="button"
          aria-pressed={value === tag}
          onClick={() => onChange(value === tag ? null : tag)}
          className={cn(
            'shrink-0 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px]',
            value === tag ? 'border-primary bg-primary/10 text-foreground' : 'border-border text-muted-foreground hover:bg-accent/50',
          )}
        >
          {tag}
        </button>
      ))}
    </div>
  );
}
