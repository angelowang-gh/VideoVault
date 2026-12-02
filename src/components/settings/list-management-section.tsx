import { useState } from 'react'
import { X, Plus } from 'lucide-react'
import { Button } from '../ui/button'
import { toast } from '../ui/toast'

export function ListManagementSection({
  icon,
  title,
  description,
  items,
  onUpdate,
}: {
  icon: React.ReactNode
  title: string
  description: string
  items: string[]
  onUpdate: (list: string[]) => Promise<void>
}) {
  const [newItem, setNewItem] = useState('')

  const handleAdd = async () => {
    const val = newItem.trim()
    if (!val || items.includes(val)) return
    await onUpdate([...items, val])
    setNewItem('')
    toast(`${title} item added`, 'success')
  }

  const handleRemove = async (item: string) => {
    await onUpdate(items.filter(i => i !== item))
    toast(`${title} item removed`, 'info')
  }

  return (
    <section>
      <div className="flex items-center gap-2 mb-4">
        {icon}
        <h3 className="text-sm font-semibold text-foreground">{title}</h3>
      </div>
      <p className="text-xs text-muted-foreground mb-4">{description}</p>

      {/* Add new */}
      <div className="flex gap-2 mb-4">
        <input
          type="text"
          placeholder={`Add new ${title.toLowerCase()} item`}
          value={newItem}
          onChange={e => setNewItem(e.target.value)}
          onKeyDown={e => e.key === 'Enter' && handleAdd()}
          className="flex-1 h-9 rounded-lg border border-border bg-surface px-3 text-sm text-foreground placeholder:text-muted-foreground focus-visible:border-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary transition-smooth"
        />
        <Button onClick={handleAdd} disabled={!newItem.trim()} size="sm">
          <Plus className="h-4 w-4 mr-1" />
          Add
        </Button>
      </div>

      {/* List */}
      <div className="flex flex-wrap gap-2">
        {items.map(item => (
          <div
            key={item}
            className="flex items-center gap-1.5 rounded-lg border border-border bg-surface px-3 py-1.5 text-sm text-foreground"
          >
            <span>{item}</span>
            <button
              onClick={() => handleRemove(item)}
              aria-label={`Remove ${item}`}
              title={`Remove ${item}`}
              className="rounded p-0.5 text-muted-foreground hover:bg-destructive/10 hover:text-destructive transition-smooth"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        ))}
        {items.length === 0 && (
          <p className="text-xs text-muted-foreground">No items yet. Add some above.</p>
        )}
      </div>
    </section>
  )
}
