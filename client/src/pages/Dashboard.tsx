import React, { useState, useRef, useEffect, useCallback, createContext, useContext, KeyboardEvent } from 'react';
import { useColumnEdgeScroll, columnScrollAttrs, columnSafeAutoScroll } from '@/hooks/use-column-edge-scroll';
import { useAuth } from '@/contexts/AuthContext';
import { capitalize, trapDialogTab } from '@/lib/utils';
import { useLocation, useSearch } from 'wouter';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Music2, Lightbulb, Plus, Clock, X, MoreHorizontal, Trash2, ChevronRight, Circle, Search, ArrowUpDown, Check, Folder, Upload, Info, MessageSquare, CheckCircle2, Share2, Sparkles, Disc, ArrowUp, ArrowDown, Pencil, FolderOutput, Minus } from 'lucide-react';
import { WaveformPlayerCard } from '@/components/daw/WaveformPlayerCard';
import { useReopenableContextMenu } from '@/hooks/use-reopenable-context-menu';
import { cn } from '@/lib/utils';
import { trackDisplayColor } from '@/lib/track-color';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog';
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogCancel,
  AlertDialogAction,
} from '@/components/ui/alert-dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { ClipInfoWindow, hasUnreadComments, markCommentsViewed, useLastViewedComments } from '@/components/daw/Clip';
import { CornerBadge } from '@/components/daw/CornerBadge';
import { UploadModal } from '@/components/daw/UploadModal';
import { LooseFileRow, LooseFileInfoProvider, useLooseFileInfoWindow, looseFileToClip } from '@/components/daw/LooseFileRow';
import { LooseFileDragOverlay } from '@/components/daw/LooseFileDragOverlay';
import { VersionMoveInUseDialog, ClipInUseDialog, describeLeaveDependents } from '@/components/daw/ClipInUseDialog';
import { AddInstrumentModal } from '@/components/daw/modals/AddInstrumentModal';
import { AddSectionModal } from '@/components/daw/modals/AddSectionModal';
import {
  type ApiClip, type ApiIdea, type ApiTrack, type ApiLooseFile,
  fetchBucket, bucketKeys, fetchLooseFiles, fetchUnassignedLooseFiles, fetchTrackLooseFiles, looseFileKeys,
  fetchClipCommentSummary, liveCommentRefetch, type ClipCommentSummary, apiClipToClip,
} from '@/lib/bucket-api';
import { useAddInstrument, useAddSection, useDeleteLooseFile, useMoveClipToIdea, useMakeClipLoose, useDeleteIdeaClip, useRemoveVersion, useDeleteTrack, useHideIdea, useRestoreTrack, useRestoreSection } from '@/hooks/use-bucket-mutations';
import { useLandingFlash, clipLandingZone } from '@/hooks/use-landing-flash';
import {
  useLooseFileOrganizeDnd,
  useActiveOrganizeDrag,
  type ActiveOrganizeDrag,
  organizeDropRules,
  type SectionDropTarget,
  type TrackDropTarget,
  type TracksDropTarget,
  useVersionMoveDnd,
  BUCKET_CLIP_DRAG_TYPE,
  type BucketClipDragData,
  useActiveDragSource,
  DRAG_SURFACE_GROUP,
  DRAG_SURFACE_ROW_HOVER,
  useDragSurfaceAttrs,
  useSpringLoadedRows,
  useNativeSpringLoadedRows,
  flashSpringOpenedColumn,
  springRowAttrs,
  type SpringLoadedRowsOptions,
  IDEA_CLIP_DRAG_TYPE,
  bucketSectionDropId,
  bucketVersionsDropId,
  bucketTrackDropId,
  bucketSectionsBackgroundDropId,
  bucketTracksBackgroundDropId,
  ideasShelfBackgroundDropId,
  IDEAS_SHELF_BACKGROUND_DROP_PREFIX,
} from '@/hooks/use-loose-file-organize-dnd';
import {
  useNativeFileDrop, takeDropFiles, NATIVE_DROP_ROW_CLASS, NATIVE_DROP_COLUMN_CLASS,
  type NativeFileDropHandlers, type NativeFileHold, type DroppedFiles,
} from '@/hooks/use-native-file-drop';
import { startDropUpload, useExtractAudioRequest, extractAudioModalProps } from '@/lib/drop-upload';
import { DndContext, useDroppable, useDraggable, type DragEndEvent, type DragStartEvent } from '@dnd-kit/core';
import { AppHeader } from '@/components/AppHeader';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useToast } from '@/hooks/use-toast';
import { ToastAction } from '@/components/ui/toast';
import { SONG_BPM_MIN, SONG_BPM_MAX, clampSongBpm } from '@shared/songTempo';

const DEFAULT_SECTIONS = ['Intro', 'Verse 1', 'Chorus 1', 'Verse 2', 'Chorus 2', 'Bridge', 'Outro'];
const DEFAULT_INSTRUMENTS = ['Drums', 'Bass', 'Guitar 1', 'Guitar 2', 'Vocals'];

interface Song {
  id: string;
  name: string;
  bpm: number | null;
  sections: string[];
  type?: 'song' | 'idea';
  createdAt: string;
  updatedAt: string;
  hasFiles?: boolean;
  // Idea-type songs only — the song's single auto-created, never-shown-in-the-UI
  // Folder (see ensureIdeaDefaultFolder on the server). Lets an Idea row in the
  // Ideas-shelf list act as an organize drop target without first being opened.
  defaultTrackId?: string;
  defaultSectionName?: string;
}

interface AlbumWithCount {
  id: string;
  name: string;
  createdAt: string;
  songCount: number;
}

interface AlbumMembership {
  albumId: string;
  albumName: string;
  songId: string;
}

interface Task {
  id: string;
  songId: string;
  songName: string;
  instrument: string;
  sectionName: string;
  status: string;
  assignee: string;
  dueDate: string | null;
  // The task's section is hidden for its track — left out of My Tasks and progress counts.
  sectionHidden: boolean;
}

const STATUS_LABEL: Record<string, string> = {
  'todo': 'To Do',
  'in-progress': 'In Progress',
};

function formatDate(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

function formatDueDate(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function parseLocalDate(dateStr: string): Date {
  const [year, month, day] = dateStr.split('-').map(Number);
  return new Date(year, month - 1, day);
}

function activityUrl(event: ActivityEvent): string {
  const base = `/songs/${event.songId}/workspace`;
  const songBase = `/songs/${event.songId}`;
  if (event.type === 'status-change' && event.taskId) {
    return `${base}?tab=production&taskId=${event.taskId}`;
  }
  if (event.type === 'task-status-change') {
    return `${base}?tab=production`;
  }
  if (event.type === 'task-comment' && event.source === 'task' && event.taskId) {
    return `${base}?tab=production&taskId=${event.taskId}`;
  }
  if (event.type === 'clip-comment' && event.source === 'clip' && event.instrument && event.sectionName) {
    const params = new URLSearchParams({
      instrument: event.instrument,
      section: event.sectionName,
      ...(event.clipId ? { clipId: event.clipId } : {}),
      openComments: 'true',
    });
    return `${base}?${params}`;
  }
  if (event.type === 'review-shared' && event.reviewId) {
    return `${songBase}?tab=review&reviewId=${event.reviewId}`;
  }
  if ((event.type === 'review-comment' || event.type === 'review-reply') && event.reviewId) {
    const params = new URLSearchParams({ tab: 'review', reviewId: event.reviewId });
    if (event.commentId) params.set('commentId', event.commentId);
    return `${songBase}?${params}`;
  }
  if (event.type === 'song-created') {
    return `/?tab=files&filter=songs&songId=${event.songId}`;
  }
  if (event.type === 'idea-created' || event.type === 'clip-moved-to-idea' || event.type === 'clip-deleted') {
    return `/?tab=files&filter=ideas&ideaId=${event.songId}`;
  }
  // The file left its Idea and is now band-wide, so there's no Idea to select —
  // just open the Ideas shelf, where it sits in Column 1.
  if (event.type === 'clip-made-loose') {
    return '/?tab=files&filter=ideas';
  }
  // Section removed for one track: open Arrangement on that track only — the section
  // itself is hidden, so there's nothing to select (Add Section restores it there).
  if (event.type === 'idea-hidden' && event.instrument) {
    return `${base}?instrument=${encodeURIComponent(event.instrument)}`;
  }
  // Song-wide remove / restore came from (and are undone in) Production.
  if (event.type === 'section-hidden' || event.type === 'section-restored') {
    return `${base}?tab=production`;
  }
  if (event.instrument && event.sectionName) {
    return `${base}?instrument=${encodeURIComponent(event.instrument)}&section=${encodeURIComponent(event.sectionName)}`;
  }
  // A version moved out to a track's shelf: open Workspace on that track (no section),
  // where the file sits below the Section list. Song-level (no track) falls through
  // to the song.
  if (event.type === 'clip-moved-to-loose' && event.instrument) {
    return `${base}?instrument=${encodeURIComponent(event.instrument)}`;
  }
  return songBase;
}

function timeAgo(ms: number): string {
  const diff = Date.now() - ms;
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days === 1) return 'yesterday';
  return `${days}d ago`;
}

interface ActivityEvent {
  type: string;
  description: string;
  timestamp: number;
  songId: string;
  songName: string;
  instrument?: string;
  sectionName?: string;
  taskId?: string;
  source?: 'clip' | 'task';
  clipId?: string;
  reviewId?: string;
  commentId?: string;
  songDeleted?: boolean; // the song is gone: plain text, no link
}


function sortByDueDate(tasks: Task[]): Task[] {
  return [...tasks].sort((a, b) => {
    if (!a.dueDate && !b.dueDate) return 0;
    if (!a.dueDate) return 1;
    if (!b.dueDate) return -1;
    return new Date(a.dueDate).getTime() - new Date(b.dueDate).getTime();
  });
}

interface EditableTagListProps {
  label: string;
  items: string[];
  onChange: (items: string[]) => void;
}

function EditableTagList({ label, items, onChange }: EditableTagListProps) {
  const [isAdding, setIsAdding] = useState(false);
  const [draft, setDraft] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  const startAdding = () => {
    setIsAdding(true);
    setTimeout(() => inputRef.current?.focus(), 0);
  };

  const commit = () => {
    const val = draft.trim();
    if (val && !items.includes(val)) onChange([...items, val]);
    setDraft('');
    setIsAdding(false);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') { e.preventDefault(); commit(); }
    if (e.key === 'Escape') { setDraft(''); setIsAdding(false); }
  };

  const remove = (i: number) => onChange(items.filter((_, idx) => idx !== i));

  return (
    <div className="space-y-2">
      <Label className="text-xs font-bold uppercase tracking-widest text-muted-foreground">{label}</Label>
      <div className="min-h-[44px] rounded-md border border-white/10 bg-black/40 px-2 py-1.5 flex flex-wrap gap-1.5 items-center">
        {items.map((item, i) => (
          <span
            key={i}
            className="inline-flex items-center gap-1 bg-white/8 border border-white/10 rounded px-2 py-0.5 text-xs font-medium text-white/80"
          >
            {item}
            <button
              type="button"
              onClick={() => remove(i)}
              className="text-white/40 hover:text-white transition-colors leading-none"
              tabIndex={-1}
            >
              <X size={10} />
            </button>
          </span>
        ))}
        {isAdding ? (
          <input
            ref={inputRef}
            value={draft}
            onChange={e => setDraft(e.target.value)}
            onKeyDown={onKeyDown}
            onBlur={commit}
            className="inline-flex bg-white/8 border border-primary/50 rounded px-2 py-0.5 text-xs text-white outline-none min-w-[80px] w-24"
          />
        ) : (
          <button
            type="button"
            onClick={startAdding}
            className="inline-flex items-center gap-1 border border-dashed border-white/20 rounded px-2 py-0.5 text-xs font-medium text-white/35 hover:text-white/70 hover:border-white/35 transition-colors"
          >
            <Plus size={10} /> Add
          </button>
        )}
      </div>
    </div>
  );
}


// ─── Ideas shelf Column 2 — shared file context menu ──────────────────────────
// One menu shape for every file rendered in an Idea's flat file list: More Info,
// Add Note, Add to Song, Promote to Song, then Remove from Idea (organized clips
// only) and Delete (both: the loose file on the preview, the clip on a card).
// Used by both the organized-clip cards (clips.map below) and the one-off loose-
// file preview, so the two can never drift apart the way independently-styled
// badges once did elsewhere in this app (see CornerBadge in the daw CLAUDE.md).
interface IdeaFileContextMenuProps {
  children: React.ReactNode;
  onMoreInfo: () => void;
  onAddNote: () => void;
  onAddToSong: () => void;
  onPromoteToSong: () => void;
  // Organized clips only (IdeaClipCard requires it; the loose-file preview never
  // passes it) — same action as dropping the card on Column 1's open space.
  onRemoveFromIdea?: () => void;
  // Loose-file preview: deletes the loose file. Organized card: deletes the clip.
  onDelete?: () => void;
}

function IdeaFileContextMenu({
  children, onMoreInfo, onAddNote, onAddToSong, onPromoteToSong, onRemoveFromIdea, onDelete,
}: IdeaFileContextMenuProps) {
  const contextMenu = useReopenableContextMenu();
  const trigger = React.isValidElement(children)
    ? React.cloneElement(children, { onContextMenuCapture: contextMenu.onContextMenuCapture } as any)
    : children;
  return (
    <ContextMenu modal={false}>
      <ContextMenuTrigger asChild>{trigger}</ContextMenuTrigger>
      <ContextMenuContent key={contextMenu.nonce} className="bg-[#0c0c0e] border-white/10 min-w-[160px] shadow-xl">
        <ContextMenuItem
          onClick={onMoreInfo}
          className="text-xs text-white/80 focus:bg-white/8 focus:text-white cursor-pointer flex items-center gap-2"
        >
          <Info size={13} className="text-white/50" /> More Info
        </ContextMenuItem>
        <ContextMenuItem
          onClick={onAddNote}
          className="text-xs text-white/80 focus:bg-white/8 focus:text-white cursor-pointer flex items-center gap-2"
        >
          <MessageSquare size={13} className="text-white/50" /> Add Note
        </ContextMenuItem>
        <ContextMenuItem
          onClick={onAddToSong}
          className="text-xs text-white/80 focus:bg-white/8 focus:text-white cursor-pointer flex items-center gap-2"
        >
          <Share2 size={13} className="text-white/50" /> Add to Song
        </ContextMenuItem>
        <ContextMenuSeparator className="bg-white/5" />
        <ContextMenuItem
          onClick={onPromoteToSong}
          className="text-xs text-primary/80 focus:bg-white/8 focus:text-primary cursor-pointer flex items-center gap-2"
        >
          <Sparkles size={13} className="text-primary/50" /> Promote to Song
        </ContextMenuItem>
        {(onRemoveFromIdea || onDelete) && <ContextMenuSeparator className="bg-white/5" />}
        {onRemoveFromIdea && (
          <ContextMenuItem
            onClick={onRemoveFromIdea}
            className="text-xs text-white/80 focus:bg-white/8 focus:text-white cursor-pointer flex items-center gap-2"
          >
            <FolderOutput size={13} className="text-white/50" /> Remove from Idea
          </ContextMenuItem>
        )}
        {onDelete && (
          <ContextMenuItem
            onClick={onDelete}
            className="text-xs text-red-400 focus:text-red-400 focus:bg-red-500/10 cursor-pointer flex items-center gap-2"
          >
            <Trash2 size={13} /> Delete
          </ContextMenuItem>
        )}
      </ContextMenuContent>
    </ContextMenu>
  );
}

// Extracted out of the Songs-mode VERSIONS column's clips.map so the reopen
// hook below can be called per-card, not once for the whole list (hooks
// can't be called inside a .map callback).
//
// Also a version drag source, modelled on IdeaClipCard: useDraggable on the <div>
// the context menu clones as its trigger, same 'bucket-clip' payload as MediaBucket's
// BucketClip (see BucketClipDragData). No transform on the source card —
// LooseFileDragOverlay renders the ghost; the card just dims in place. The play
// button, waveform canvas and comment badge stop left-button pointerdown, so a drag
// starts from the rest of the card. The drag id ('songs-clip-{id}') is distinct from
// BucketClip's ('bucket-{id}') and loose-file rows' ('loose-{id}').
interface SongsClipContextMenuCardProps {
  clip: ApiClip;
  dragData: BucketClipDragData;
  onMoreInfo: () => void;
  onAddNote: () => void;
  onMarkFinal: () => void;
  // "Remove from Section" (song-level loose file, Move B). Omitted where it isn't
  // offered — an Idea, or a Full Take version.
  onMoveOut?: () => void;
  // "Remove" (soft remove, with the in-use check). Hosted by Dashboard() so its
  // dialog survives this card unmounting.
  onRemove: () => void;
  // Comment badge — the card's notes badge, rendered only when present.
  notesBadge?: React.ReactNode;
}

function SongsClipContextMenuCard({ clip, dragData, onMoreInfo, onAddNote, onMarkFinal, onMoveOut, onRemove, notesBadge }: SongsClipContextMenuCardProps) {
  const contextMenu = useReopenableContextMenu();
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: `songs-clip-${clip.id}`,
    data: dragData,
  });
  // Landing flash (use-landing-flash.ts) — zone from the clip's own section.
  const cardRef = useRef<HTMLDivElement | null>(null);
  useLandingFlash(clip.id, clipLandingZone(clip.ideaId), cardRef);
  return (
    <ContextMenu modal={false}>
      <ContextMenuTrigger asChild>
        <div
          ref={setNodeRef}
          {...listeners}
          {...attributes}
          onContextMenuCapture={contextMenu.onContextMenuCapture}
          // focus-visible:outline-none — the dnd-kit attributes make this div focusable
          // (tabIndex 0); same fix as BucketClip and TimelineClip.
          className={cn('cursor-grab active:cursor-grabbing select-none transition-opacity focus-visible:outline-none', isDragging && 'opacity-40')}
        >
          <WaveformPlayerCard src={clip.src} name={clip.name} duration={clip.duration} isFinal={clip.isFinal} waveformHeight={20} cardRef={cardRef}>
            {notesBadge}
          </WaveformPlayerCard>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent key={contextMenu.nonce} className="bg-[#0c0c0e] border-white/10 min-w-[160px] shadow-xl">
        <ContextMenuItem
          onClick={onMoreInfo}
          className="text-xs text-white/80 focus:bg-white/8 focus:text-white cursor-pointer flex items-center gap-2"
        >
          <Info size={13} className="text-white/50" /> More Info
        </ContextMenuItem>
        <ContextMenuItem
          onClick={onAddNote}
          className="text-xs text-white/80 focus:bg-white/8 focus:text-white cursor-pointer flex items-center gap-2"
        >
          <MessageSquare size={13} className="text-white/50" /> Add Note
        </ContextMenuItem>
        <ContextMenuItem
          onClick={onMarkFinal}
          disabled={clip.isFinal}
          className="text-xs text-white/80 focus:bg-white/8 focus:text-white cursor-pointer flex items-center gap-2 disabled:opacity-40"
        >
          <CheckCircle2 size={13} className={clip.isFinal ? 'text-primary' : 'text-white/50'} />
          {clip.isFinal ? 'Already Final' : 'Mark as Final'}
        </ContextMenuItem>
        {onMoveOut && (
          <>
            <ContextMenuSeparator className="bg-white/5" />
            <ContextMenuItem
              onClick={onMoveOut}
              className="text-xs text-white/80 focus:bg-white/8 focus:text-white cursor-pointer flex items-center gap-2"
            >
              <FolderOutput size={13} className="text-white/50" /> Remove from Section
            </ContextMenuItem>
          </>
        )}
        {!onMoveOut && <ContextMenuSeparator className="bg-white/5" />}
        <ContextMenuItem
          onClick={onRemove}
          className="text-xs text-red-400 focus:text-red-400 focus:bg-red-500/10 cursor-pointer flex items-center gap-2"
        >
          <Minus size={13} /> Remove
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

// Converts a loose file into the same ApiClip shape Add to Song / Promote to
// Song already consume, so both flows run completely unmodified against a
// loose-file source — they only ever read src/name/metadata/duration/id off
// the object, all of which a loose file already has. `ideaId`/`sectionName`
// are meaningless placeholders (never read by either flow); `addedToSongs` is
// omitted since a loose file has no such history and neither flow's "mark
// source as added" step runs for a loose source (see addToSongSourceIsLoose /
// promoteSourceIsLoose in the component below).
// The user-entered Musical Intelligence fields a copy (Add to Song / Promote to
// Song) carries over from its source. The technical fields (format, sample rate,
// ...) come fresh from the re-upload instead.
function carriedMusicalMetadata(m: ApiClip['metadata']) {
  return {
    timeSignature: m?.timeSignature ?? '',
    key: m?.key ?? '',
    bpm: m?.bpm ?? 0,
    tags: m?.tags ?? [],
  };
}

// Copies the source's notes onto a copy's freshly created clip. NOT idempotent —
// the server re-copies on every call — so each copy flow calls this exactly once
// and never retries. Resolves to whether it succeeded; never throws, since the
// file copy itself has already succeeded by the time this runs.
async function copyNotesToClip(destClipId: string, source: { kind: 'clip' | 'loose'; id: string }): Promise<boolean> {
  try {
    const res = await fetch(`/api/clips/${destClipId}/comments/copy-from`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

const NOTES_NOT_COPIED = "The file was copied, but its notes didn't copy.";

function looseFileAsApiClip(lf: ApiLooseFile): ApiClip {
  return {
    id: lf.id,
    ideaId: '',
    name: lf.name,
    type: lf.type,
    color: lf.color,
    start: 0,
    duration: lf.duration,
    src: lf.src,
    isFinal: false,
    sectionName: null,
    metadata: lf.metadata,
    createdAt: lf.createdAt,
  };
}

// ─── Idea list row (Ideas shelf, Column 1) ────────────────────────────────────
// Ideas have no Folder-selection step — every idea-type song has exactly one
// auto-created, never-shown Folder (see ensureIdeaDefaultFolder on the server),
// exposed here as idea.defaultTrackId/defaultSectionName. That lets this row
// double as the organize drop target for a dragged loose file, without the user
// ever opening the Idea first.
interface IdeaListRowProps {
  idea: Song;
  isSelected: boolean;
  onSelect: () => void;
  /** Finder file drop — uploads into this Idea. */
  onFileDrop: (files: File[]) => void;
  /** Right-click "Delete Idea" — opens the confirmation; never changes the selection. */
  onDelete: () => void;
}

function IdeaListRow({ idea, isSelected, onSelect, onFileDrop, onDelete }: IdeaListRowProps) {
  // modal={false} + reopen nonce, same as the shelf's file menus: a modal menu would
  // lock body pointer-events, and a right-click on another row should just move it.
  const contextMenu = useReopenableContextMenu();
  const nativeDrop = useNativeFileDrop({
    enabled: !!idea.defaultTrackId && !!idea.defaultSectionName,
    onDrop: onFileDrop,
  });
  // Also the drop target for an organized clip dragged out of Column 2 (move to
  // this Idea) — ideaSongId identifies the destination for that drag. The row the
  // clip came from stays ENABLED (a disabled row is invisible to collision
  // detection, so the drop would fall through to whatever lies beneath) but shows
  // no highlight, and Dashboard's clip-move handler treats the drop as a cancel.
  const activeDrag = useActiveDragSource();
  const isOwnIdea = activeDrag?.type === IDEA_CLIP_DRAG_TYPE && activeDrag.sourceSongId === idea.id;
  const { setNodeRef, isOver } = useDroppable({
    id: bucketSectionDropId(idea.id),
    disabled: !idea.defaultTrackId || !idea.defaultSectionName,
    data: (idea.defaultTrackId && idea.defaultSectionName)
      ? { trackId: idea.defaultTrackId, sectionName: idea.defaultSectionName, ideaSongId: idea.id }
      : undefined,
  });

  return (
    <ContextMenu modal={false}>
    <ContextMenuTrigger asChild>
    <button
      ref={setNodeRef}
      onClick={onSelect}
      onContextMenuCapture={contextMenu.onContextMenuCapture}
      {...nativeDrop.handlers}
      className={cn(
        'w-full flex items-center justify-between p-2 rounded text-xs transition-all border border-transparent',
        isSelected
          ? 'bg-primary/20 text-primary shadow-[inset_0_0_10px_rgba(212,175,55,0.05)]'
          // Plain hover is off while any dnd-kit drag is active (the Column 1 wrapper
          // is a drag surface — see IdeasShelfBackgroundDropZone). During a drag
          // the drop highlight below is the only feedback, so hover never overrides it.
          : cn('text-muted-foreground', DRAG_SURFACE_ROW_HOVER),
        ((isOver && !isOwnIdea) || nativeDrop.isOver) && NATIVE_DROP_ROW_CLASS
      )}
    >
      <div className="flex items-center gap-2 min-w-0">
        <Folder size={13} className="shrink-0" fill={idea.hasFiles ? 'currentColor' : 'none'} />
        <span className="font-bold tracking-tight truncate">{idea.name}</span>
      </div>
      <ChevronRight size={12} className="opacity-40 shrink-0 ml-1" />
    </button>
    </ContextMenuTrigger>
    <ContextMenuContent key={contextMenu.nonce} className="bg-[#0c0c0e] border-white/10 min-w-[160px] shadow-xl">
      <ContextMenuItem
        onClick={onDelete}
        className="text-xs text-red-400 focus:text-red-400 focus:bg-red-500/10 cursor-pointer flex items-center gap-2"
      >
        <Trash2 size={13} /> Delete Idea
      </ContextMenuItem>
    </ContextMenuContent>
    </ContextMenu>
  );
}

// Sort order for the Ideas shelf's flat file list — case-insensitive, natural.
const IDEA_FILE_NAME_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

// ─── Idea file card (Ideas shelf, Column 2) ───────────────────────────────────
// One organized clip in the selected Idea's flat file list, draggable onto another
// Idea row in Column 1 to move it there (Finder-style — a move, never a copy). A
// child component so useDraggable runs once per card inside the DndContext. The
// draggable node is the <div> IdeaFileContextMenu clones as its trigger (Radix Slot
// composes the refs). The play button, waveform canvas and comment badge all stop
// left-button pointerdown, so a drag starts from the rest of the card: the name/
// duration row, the padding, and the addedToSongs pill row. No transform on the
// source card — LooseFileDragOverlay renders the ghost; the card just dims in place.
interface IdeaClipCardProps extends Omit<IdeaFileContextMenuProps, 'children' | 'onRemoveFromIdea' | 'onDelete'> {
  onRemoveFromIdea: () => void;
  onDelete: () => void;
  clip: ApiClip;
  sourceSongId: string;
  // Render prop: receives the ref for the WaveformPlayerCard's root (cardRef), which
  // the landing flash animates — the card is built at the call site.
  children: (cardRef: React.Ref<HTMLDivElement>) => React.ReactNode;
}

function IdeaClipCard({ clip, sourceSongId, children, ...menuProps }: IdeaClipCardProps) {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: `idea-clip-${clip.id}`,
    data: { type: IDEA_CLIP_DRAG_TYPE, clip, sourceSongId },
  });
  // Landing flash (use-landing-flash.ts) — zone from the clip's own Idea.
  const cardRef = useRef<HTMLDivElement | null>(null);
  useLandingFlash(clip.id, clipLandingZone(clip.ideaId), cardRef);
  return (
    <IdeaFileContextMenu {...menuProps}>
      <div
        ref={setNodeRef}
        {...listeners}
        {...attributes}
        // focus-visible:outline-none — the dnd-kit attributes make this div focusable
        // (tabIndex 0); same fix as BucketClip and TimelineClip.
        className={cn('cursor-grab active:cursor-grabbing select-none transition-opacity focus-visible:outline-none', isDragging && 'opacity-40')}
      >
        {children(cardRef)}
      </div>
    </IdeaFileContextMenu>
  );
}

// ─── Loose-file preview card (Ideas shelf, Column 2) ─────────────────────────
// The one-off preview of a loose file, draggable onto an Idea row to organize it —
// same payload shape as LooseFileRow's, so looseFileOrganizeDnd handles the drop,
// the destination refresh and the view following the file with no extra code. The
// draggable id differs from the Column 1 row's (`loose-{id}`), which is mounted at
// the same time for the same file. Drag handle, dimming and no-transform rules are
// IdeaClipCard's (see above). Column 2 is disabled while a preview shows and Column
// 1's background only accepts idea-clip drags, so only an Idea row takes this drop.
interface IdeaLooseFilePreviewCardProps extends Omit<IdeaFileContextMenuProps, 'children' | 'onRemoveFromIdea'> {
  looseFile: ApiLooseFile;
  children: React.ReactNode;
}

function IdeaLooseFilePreviewCard({ looseFile, children, ...menuProps }: IdeaLooseFilePreviewCardProps) {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: `loose-preview-${looseFile.id}`,
    data: { clip: looseFileToClip(looseFile), type: 'loose-file', songId: looseFile.songId, trackId: looseFile.trackId },
  });
  return (
    <IdeaFileContextMenu {...menuProps}>
      <div
        ref={setNodeRef}
        {...listeners}
        {...attributes}
        // focus-visible:outline-none — the dnd-kit attributes make this div focusable
        // (tabIndex 0); same fix as BucketClip and TimelineClip.
        className={cn('cursor-grab active:cursor-grabbing select-none transition-opacity focus-visible:outline-none', isDragging && 'opacity-40')}
      >
        {children}
      </div>
    </IdeaFileContextMenu>
  );
}

// ─── Songs quick-browser Section row (Column 3) ──────────────────────────────
// Same organize drop target as MediaBucket's SectionFolderRow / the Ideas
// shelf's IdeaListRow above (`bucket-section||{ideaId}`, same {trackId,
// sectionName} data shape) — kept as its own component rather than reusing
// SectionFolderRow because that one also renders a "Remove Section" context
// menu this view has never had; adding it here would be a behavior change
// beyond what this session asked for. Existing className/structure preserved
// exactly, drop highlight added additively.

interface SongsSectionRowProps {
  idea: ApiIdea;
  isSelected: boolean;
  onSelect: () => void;
  /** Finder file drop — uploads into this section as a real clip. */
  onFileDrop: (files: File[]) => void;
  songId: string;
  trackName: string;
  /** Finder-drag spring (useNativeSpringLoadedRows) — undefined for the selected section. */
  nativeHold?: NativeFileHold;
  /** Right-click "Remove Section" (opens Dashboard's confirmation). Omitted = no menu (an Idea). */
  onRemove?: () => void;
}

function SongsSectionRow({ idea, isSelected, onSelect, onFileDrop, songId, trackName, nativeHold, onRemove }: SongsSectionRowProps) {
  const hasFiles = idea.clips.length > 0;
  const nativeDrop = useNativeFileDrop({ onDrop: onFileDrop, hold: nativeHold });
  const target: SectionDropTarget = {
    trackId: idea.trackId, sectionName: idea.sectionName, ideaId: idea.id,
    songId, isFullTake: idea.isFullTake ?? false, trackName,
  };
  const dropId = bucketSectionDropId(idea.id);
  const { setNodeRef, isOver } = useDroppable({
    id: dropId,
    data: target,
  });
  // Highlight only when this row accepts the active drag (organizeDropRules). Read
  // from SongsDragSurface, not useActiveOrganizeDrag: this row mounts mid-drag
  // after a track spring and would miss onDragStart.
  const activeDrag = useSongsActiveDrag();
  const accepts = organizeDropRules.sectionRow(activeDrag, target);

  const row = (
    <button
      ref={setNodeRef}
      onClick={onSelect}
      {...nativeDrop.handlers}
      {...springRowAttrs(dropId)}
      className={cn(
        'w-full flex items-center justify-between p-2 rounded text-xs transition-all border border-transparent',
        isSelected
          ? 'bg-primary/20 text-primary shadow-[inset_0_0_10px_rgba(212,175,55,0.05)]'
          : cn('text-muted-foreground', DRAG_SURFACE_ROW_HOVER),
        ((isOver && accepts) || nativeDrop.isOver) && NATIVE_DROP_ROW_CLASS
      )}
    >
      <div className="flex items-center gap-2 min-w-0">
        <Folder size={13} className="shrink-0" fill={hasFiles ? 'currentColor' : 'none'} />
        <span className="font-bold tracking-tight truncate">{idea.sectionName}</span>
      </div>
      {hasFiles && (
        <span className="text-[9px] text-muted-foreground/50 shrink-0 ml-1 tabular-nums">{idea.clips.length}</span>
      )}
    </button>
  );
  if (!onRemove) return row;
  // Same item as MediaBucket's SectionFolderRow. Right-click doesn't select the row
  // (as there); the trigger's Slot merges its ref with useDroppable's setNodeRef.
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{row}</ContextMenuTrigger>
      <ContextMenuContent className="bg-popover border-border">
        <ContextMenuItem
          className="text-red-400 focus:text-red-400 focus:bg-red-400/10 text-xs"
          onClick={onRemove}
        >
          Remove Section
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

// ─── Songs quick-browser Track row (Column 2) ─────────────────────────────────
// Assign-track drop target, same as MediaBucket's TrackFolderRow: a loose file
// dropped here moves into this Track's Track-scoped resting tier (bucketTrackDropId,
// { trackId } data). A child component so useDroppable runs inside the DndContext
// (see SongsFilesColumnDropZone below for why that matters).
//
// Own-track rule: a file already scoped to THIS track keeps the row an ENABLED
// droppable (so it still beats the Tracks-column background, which would otherwise
// un-assign it) with no highlight — handleDragEnd in use-loose-file-organize-dnd
// cancels that drop. isOver ignores disabled/own-track state, so the highlight is
// gated on organizeDropRules.trackRow. The active drag comes from SongsDragSurface
// (useSongsActiveDrag), which re-renders rows only on drag start/end.
interface SongsTrackRowProps {
  track: ApiTrack;
  isSelected: boolean;
  onSelect: () => void;
  /** Finder file drop — a loose file on THIS track (Track-scoped tier). */
  onFileDrop: (files: File[]) => void;
  /** Finder-drag spring (useNativeSpringLoadedRows) — undefined for the selected Track. */
  nativeHold?: NativeFileHold;
  /** Right-click "Remove Track" (opens Dashboard's confirmation). Omitted = no menu (an Idea). */
  onRemove?: () => void;
}

function SongsTrackRow({ track, isSelected, onSelect, onFileDrop, nativeHold, onRemove }: SongsTrackRowProps) {
  const nativeDrop = useNativeFileDrop({ onDrop: onFileDrop, hold: nativeHold });
  // Organized clips OR a Track-scoped loose file both count as content.
  const hasFiles = track.ideas.some(i => i.clips.length > 0) || track.hasLooseFiles;
  const target: TrackDropTarget = { trackId: track.id, songId: track.songId, trackName: track.name };
  const accepts = organizeDropRules.trackRow(useSongsActiveDrag(), target);
  const dropId = bucketTrackDropId(track.id);
  const { setNodeRef, isOver } = useDroppable({
    id: dropId,
    data: target,
  });

  const row = (
    <button
      ref={setNodeRef}
      onClick={onSelect}
      {...nativeDrop.handlers}
      {...springRowAttrs(dropId)}
      className={cn(
        'w-full flex items-center justify-between p-2 rounded text-xs transition-all border border-transparent',
        isSelected
          ? 'bg-primary/20 text-primary shadow-[inset_0_0_10px_rgba(212,175,55,0.05)]'
          : cn('text-muted-foreground', DRAG_SURFACE_ROW_HOVER),
        ((isOver && accepts) || nativeDrop.isOver) && NATIVE_DROP_ROW_CLASS
      )}
    >
      <div className="flex items-center gap-2 min-w-0">
        <Folder size={13} className="shrink-0" fill={hasFiles ? 'currentColor' : 'none'} />
        <span className="font-bold tracking-tight truncate">{track.name}</span>
      </div>
      <ChevronRight size={12} className="opacity-40 shrink-0" />
    </button>
  );
  if (!onRemove) return row;
  // Same item as MediaBucket's TrackFolderRow. Right-click doesn't select the row
  // (as there); the trigger's Slot merges its ref with useDroppable's setNodeRef.
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{row}</ContextMenuTrigger>
      <ContextMenuContent className="bg-popover border-border">
        <ContextMenuItem
          className="text-red-400 focus:text-red-400 focus:bg-red-400/10 text-xs"
          onClick={onRemove}
        >
          Remove Track
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

// ─── Songs quick-browser spring-loaded Track and Section rows ─────────────────
// Renders nothing — mounts useSpringLoadedRows inside the Songs DndContext
// (Dashboard() itself sits outside it, so the hook can't be called there). The
// options are Dashboard's songsSpringOptions, shared with the Finder-drag spring
// (useNativeSpringLoadedRows, which needs no DndContext and runs in Dashboard()).
function SongsSpringLoadedRows({ options }: {
  options: SpringLoadedRowsOptions<SongsSpringSelection>;
}) {
  useSpringLoadedRows(options);
  return null;
}

type SongsSpringSelection = { trackId: string | null; sectionId: string | null };

// ─── Songs quick-browser root ──────────────────────────────────────────────────
// The browser's outer box, as a drag surface (useDragSurfaceAttrs): during any
// dnd-kit drag, rows drop their plain hover so only real drop targets light up. A
// child component because the hook must run inside the Songs DndContext.
//
// Also the one owner of the active organize drag for every Songs-browser drop
// target (SongsActiveDragContext), same as MediaBucket passing its single
// useActiveOrganizeDrag value to every row. It stays mounted for the whole drag;
// rows that mount mid-drag (Section rows after a track spring) never see
// onDragStart, so a per-row useActiveOrganizeDrag would stay null for them.
const SongsActiveDragContext = createContext<ActiveOrganizeDrag | null>(null);

function useSongsActiveDrag(): ActiveOrganizeDrag | null {
  return useContext(SongsActiveDragContext);
}

function SongsDragSurface({ className, children }: { className?: string; children: React.ReactNode }) {
  const dragSurfaceAttrs = useDragSurfaceAttrs();
  const activeDrag = useActiveOrganizeDrag();
  // Columns edge-scroll vertically during a drag (dnd-kit can't: see the hook).
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  useColumnEdgeScroll(surfaceRef);
  return (
    <SongsActiveDragContext.Provider value={activeDrag}>
      <div ref={surfaceRef} {...dragSurfaceAttrs} className={cn(DRAG_SURFACE_GROUP, className)}>
        {children}
      </div>
    </SongsActiveDragContext.Provider>
  );
}

// ─── Songs quick-browser Column 2 (Tracks) background drop target ────────────
// Un-assign target, same as MediaBucket's Tracks-column background: a Track-scoped
// loose file dropped on open column space has its trackId cleared and returns to
// the plain song-scoped shelf. Enabled ONLY while a Track-scoped loose file is
// being dragged — disabled for plain Tracks-column files and every other drag
// type. Nests every Track row; Track rows win via matchOrganizeDropTarget's
// background-is-a-fallback rule. Stable id suffix. Native OS-file drop handlers
// are passed in (useNativeFileDrop) — a Finder drop here is a song-level loose file.
interface SongsTracksColumnDropZoneProps {
  /** The selected song — a version of it may move here (Move B). */
  songId: string | null;
  className?: string;
  children: React.ReactNode;
  /** Finder file drop handlers (useNativeFileDrop). */
  nativeDropHandlers: NativeFileDropHandlers;
}

function SongsTracksColumnDropZone({
  songId, className, children, nativeDropHandlers,
}: SongsTracksColumnDropZoneProps) {
  // organizeDropRules.tracksBackground decides both enabled and highlight.
  const activeDrag = useSongsActiveDrag();
  const target: TracksDropTarget | null = songId ? { unassign: true, songId } : null;
  const disabled = !target || !organizeDropRules.tracksBackground(activeDrag, target);
  const { setNodeRef, isOver } = useDroppable({
    id: bucketTracksBackgroundDropId('songs-browser-tracks-column'),
    disabled,
    data: target ?? undefined,
  });

  return (
    <div
      ref={setNodeRef}
      // isOver ignores disabled — gate the highlight on both.
      className={cn(className, isOver && !disabled && 'bg-primary/5')}
      {...nativeDropHandlers}
    >
      {children}
    </div>
  );
}

// ─── Songs quick-browser Column 3 (Sections) background drop target ──────────
// Second assign-track entry point for the selected Track, same as MediaBucket's
// Sections-column background. Disabled with no Track selected. Nests every Section
// row (Section rows win — fallback-only in matchOrganizeDropTarget). Own-track
// drags cancel in handleDragEnd, so organizeDropRules.sectionsBackground suppresses
// the highlight for them.
interface SongsSectionsColumnDropZoneProps {
  selectedTrackId: string | null;
  /** The selected track's name and song — a version may move to its shelf (Move C). */
  selectedTrackName: string | null;
  songId: string | null;
  /** Bumped by Dashboard each time a Track springs open (never on a click); each
   *  change flashes this column. 0 = no spring yet. */
  flashNonce: number;
  className?: string;
  children: React.ReactNode;
  /** Finder file drop handlers — a loose file on the selected Track. */
  nativeDropHandlers: NativeFileDropHandlers;
}

function SongsSectionsColumnDropZone({ selectedTrackId, selectedTrackName, songId, flashNonce, className, children, nativeDropHandlers }: SongsSectionsColumnDropZoneProps) {
  const target: TrackDropTarget | null = selectedTrackId && songId && selectedTrackName
    ? { trackId: selectedTrackId, songId, trackName: selectedTrackName }
    : null;
  const accepts = organizeDropRules.sectionsBackground(useSongsActiveDrag(), target);
  const { setNodeRef, isOver } = useDroppable({
    id: bucketSectionsBackgroundDropId('songs-browser-sections-column'),
    disabled: !target,
    data: target ?? undefined,
  });
  // Same node, also held for the spring-open flash. This div never unmounts on a
  // track change (only its contents swap), so the animation isn't lost.
  const columnRef = useRef<HTMLDivElement | null>(null);
  const setColumnRef = useCallback((node: HTMLDivElement | null) => {
    columnRef.current = node;
    setNodeRef(node);
  }, [setNodeRef]);
  useEffect(() => {
    if (flashNonce > 0) flashSpringOpenedColumn(columnRef.current);
  }, [flashNonce]);

  return (
    <div ref={setColumnRef} className={cn(className, isOver && accepts && 'bg-primary/5')} {...nativeDropHandlers}>
      {children}
    </div>
  );
}

// ─── Songs quick-browser Column 4 (Files) organize drop target ───────────────
// Same (trackId, sectionName) pair as its Column 3 Section row above. This MUST be
// its own component, not a useDroppable() call inlined in Dashboard's own function
// body: useDroppable() reads dnd-kit's DndContext via React Context, which is only
// visible to components that are actual React-tree descendants of <DndContext>.
// Dashboard's own render function calls its hooks BEFORE returning the JSX that
// contains <DndContext> — so a useDroppable() call living directly in Dashboard()
// resolves against dnd-kit's context default (a no-op dispatch), never the live
// DndContext instance, and silently never registers at all. Root-caused while
// migrating this surface onto the shared use-loose-file-organize-dnd hook: the
// drop target was completely inert (not just mis-keyed) for as long as it was
// declared this way. IdeaListRow/SongsSectionRow never had this problem because
// they're already separate child components rendered inside the DndContext tree.
interface SongsFilesColumnDropZoneProps {
  selectedSection: ApiIdea | null;
  songId: string | null;
  trackName: string | null;
  /** Bumped by Dashboard each time a Section springs open (never on a click); each
   *  change flashes this column. 0 = no spring yet. */
  flashNonce: number;
  className?: string;
  children: React.ReactNode;
  /** Finder file drop handlers (useNativeFileDrop). */
  nativeDropHandlers: NativeFileDropHandlers;
}

function SongsFilesColumnDropZone({
  selectedSection, songId, trackName, flashNonce, className, children, nativeDropHandlers,
}: SongsFilesColumnDropZoneProps) {
  // Same SectionDropTarget as the selected section's own row.
  const target: SectionDropTarget | null = selectedSection && songId && trackName
    ? {
        trackId: selectedSection.trackId, sectionName: selectedSection.sectionName, ideaId: selectedSection.id,
        songId, isFullTake: selectedSection.isFullTake ?? false, trackName,
      }
    : null;
  const { setNodeRef, isOver } = useDroppable({
    id: bucketVersionsDropId('songs-files-column'),
    disabled: !target,
    data: target ?? undefined,
  });
  // Same node, also held for the spring-open flash. This div never unmounts on a
  // section change (only its contents swap), so the animation isn't lost.
  const columnRef = useRef<HTMLDivElement | null>(null);
  const setColumnRef = useCallback((node: HTMLDivElement | null) => {
    columnRef.current = node;
    setNodeRef(node);
  }, [setNodeRef]);
  useEffect(() => {
    if (flashNonce > 0) flashSpringOpenedColumn(columnRef.current);
  }, [flashNonce]);
  // A version drag starts INSIDE this column, so isOver is true from its first
  // frame — only the rule decides whether that means anything (its own section
  // never accepts it).
  const accepts = organizeDropRules.filesColumn(useSongsActiveDrag(), target);

  return (
    <div
      ref={setColumnRef}
      className={cn(className, isOver && accepts && 'bg-primary/5')}
      {...nativeDropHandlers}
    >
      {children}
    </div>
  );
}

// ─── Ideas shelf Column 2 (Files) organize drop target ───────────────────────
// Same shape as SongsFilesColumnDropZone above — a proper child component (not a
// useDroppable() call inlined in Dashboard's own function body, for the same
// React-context reason documented there). `selectedInstrument` here is the
// Idea's single auto-created Folder (see ensureIdeaDefaultFolder on the server),
// never chosen by the user — Ideas have no Folder-selection UI at all.
interface IdeaFilesColumnDropZoneProps {
  selectedInstrument: ApiTrack | null;
  /** True while a loose-file preview shows — Column 2 is then no destination. */
  disabled?: boolean;
  className?: string;
  children: React.ReactNode;
  /** Finder file drop handlers (useNativeFileDrop). */
  nativeDropHandlers: NativeFileDropHandlers;
}

function IdeaFilesColumnDropZone({
  selectedInstrument, disabled = false, className, children, nativeDropHandlers,
}: IdeaFilesColumnDropZoneProps) {
  const idea = selectedInstrument?.ideas[0];
  const { setNodeRef, isOver } = useDroppable({
    id: bucketVersionsDropId('ideas-shelf-files-column'),
    disabled: !idea || disabled,
    data: idea ? { trackId: idea.trackId, sectionName: idea.sectionName } : undefined,
  });
  // An organized clip dragged within Column 2 is already in this container — no
  // highlight, and the drop is a no-op (its payload isn't a loose file, and this
  // target carries no ideaSongId for the clip-move handler).
  const activeDrag = useActiveDragSource();
  const isOwnContainer = activeDrag?.type === IDEA_CLIP_DRAG_TYPE;

  return (
    <div
      ref={setNodeRef}
      // isOver ignores disabled — gate the highlight on both.
      className={cn(className, isOver && !isOwnContainer && !!idea && !disabled && 'bg-primary/5')}
      {...nativeDropHandlers}
    >
      {children}
    </div>
  );
}

// ─── Ideas shelf Column 1 (Ideas list) background drop target ────────────────
// Drop an organized clip dragged out of Column 2 onto Column 1's open space to turn
// it back into a band-wide loose file (POST /api/clips/:clipId/make-loose). Enabled
// ONLY while an idea-clip drag is active — disabled for loose-file drags and every
// other drag type. Nests every Idea row; Idea rows win via matchOrganizeDropTarget's
// background-is-a-fallback rule (the unassigned LooseFileRows here are draggables,
// not droppables, so a drop on one lands on this background — the file joins them).
// Stable id suffix. Its highlight is its own; the native OS-file drop highlight on
// the Column 1 wrapper (useNativeFileDrop) is a separate mechanism.
//
// Also the Finder-style "click blank space to deselect" target: onBlankClick fires
// only when both the primary-button pointerdown and the click land on this wrapper
// itself (row gaps and padding included), never on a row or button inside it. The
// pointerdown target is recorded so a drag or press that ends over blank space,
// but started elsewhere, never deselects.
interface IdeasShelfBackgroundDropZoneProps {
  className?: string;
  children: React.ReactNode;
  onBlankClick: () => void;
}

function IdeasShelfBackgroundDropZone({ className, children, onBlankClick }: IdeasShelfBackgroundDropZoneProps) {
  const pressedOnBlankRef = useRef(false);
  const activeDrag = useActiveDragSource();
  const dragSurfaceAttrs = useDragSurfaceAttrs();
  const disabled = activeDrag?.type !== IDEA_CLIP_DRAG_TYPE;
  const { setNodeRef, isOver } = useDroppable({
    id: ideasShelfBackgroundDropId('ideas-shelf-ideas-column'),
    disabled,
    data: { makeLoose: true },
  });

  return (
    // isOver ignores disabled — gate the highlight on both. This list is a drag
    // surface (useDragSurfaceAttrs): during any dnd-kit drag, rows' plain hover
    // (not-group-data-[dnd-active]/drag-surface:hover:*) is off, so only real drop
    // targets light up. A loose-file row is never a target itself — an organized-
    // card drop on one lands on this background, which shows its own ring.
    <div
      ref={setNodeRef}
      {...dragSurfaceAttrs}
      className={cn(DRAG_SURFACE_GROUP, className, isOver && !disabled && 'bg-primary/5 ring-1 ring-inset ring-primary/40')}
      onPointerDown={(e) => { pressedOnBlankRef.current = e.button === 0 && e.target === e.currentTarget; }}
      onClick={(e) => {
        const pressedOnBlank = pressedOnBlankRef.current;
        pressedOnBlankRef.current = false;
        if (pressedOnBlank && e.target === e.currentTarget) onBlankClick();
      }}
    >
      {children}
    </div>
  );
}

export default function Dashboard() {
  const [, setLocation] = useLocation();
  const search = useSearch();
  const queryClient = useQueryClient();
  const { user } = useAuth();

  const [isChoiceOpen, setIsChoiceOpen] = useState(false);
  const [isNewProjectOpen, setIsNewProjectOpen] = useState(false);
  const [createSongSource, setCreateSongSource] = useState<'header' | 'browser'>('header');
  const [newName, setNewName] = useState('');
  const [newBpm, setNewBpm] = useState('120');
  const [newSections, setNewSections] = useState<string[]>(DEFAULT_SECTIONS);
  const [newInstruments, setNewInstruments] = useState<string[]>(DEFAULT_INSTRUMENTS);

  const [isNewIdeaOpen, setIsNewIdeaOpen] = useState(false);
  const [newIdeaName, setNewIdeaName] = useState('');

  // Ideas shelf — a loose (unorganized) file has no bucket-clip card of its own,
  // so clicking one (Column 1's unassigned list, or an Idea's own not-yet-organized
  // files in Column 2) loads it here to render a one-off preview in the Files
  // column. Mutually exclusive with the normal selected-Idea flat file list —
  // selecting an Idea clears it (see the ideas auto-select effect below).
  const [previewLooseFile, setPreviewLooseFile] = useState<ApiLooseFile | null>(null);

  const { data: songs = [], isLoading } = useQuery<Song[]>({
    queryKey: ['songs'],
    queryFn: () => fetch('/api/songs').then(r => r.json()),
  });

  const { data: settings } = useQuery({
    queryKey: ['settings'],
    queryFn: () => fetch('/api/settings').then(r => r.json()),
  });

  const { data: allTasks = [] } = useQuery<Task[]>({
    queryKey: ['all-tasks'],
    queryFn: () => fetch('/api/tasks').then(r => r.json()),
  });

  const tabParam = new URLSearchParams(search).get('tab');
  const filterParam = new URLSearchParams(search).get('filter');
  const activeTab: 'dashboard' | 'files' = tabParam === 'files' ? 'files'
    : tabParam === 'dashboard' ? 'dashboard'
    : (localStorage.getItem('patchbay-last-home-tab') === 'files' ? 'files' : 'dashboard');
  const filesFilter: 'songs' | 'ideas' | 'albums' = filterParam === 'ideas' ? 'ideas' : filterParam === 'albums' ? 'albums' : 'songs';
  const [filesSort, setFilesSort] = useState<'recent' | 'name-asc' | 'name-desc'>('recent');
  const [selectedFile, setSelectedFile] = useState<Song | null>(null);
  const [selectedInstrument, setSelectedInstrument] = useState<ApiTrack | null>(null);
  const [selectedSection, setSelectedSection] = useState<ApiIdea | null>(null);
  const [isUploadOpen, setIsUploadOpen] = useState(false);
  // A dropped video's "Extract audio" toast action: opens the UploadModal with the
  // videos and the drop's destination preset instead of the current selection.
  // Cleared when the dialog closes, so the Upload buttons (which never set it) keep
  // following the selection exactly as before.
  const extractAudio = useExtractAudioRequest();
  const [uploadMode, setUploadMode] = useState<'placed' | 'loose' | 'band-loose'>('placed');
  const [infoClip, setInfoClip] = useState<ApiClip | null>(null);
  const [infoFocusNotes, setInfoFocusNotes] = useState(false);
  const [infoFocusComments, setInfoFocusComments] = useState(false);

  const [addToSongClip, setAddToSongClip] = useState<ApiClip | null>(null);
  // True when addToSongClip was converted from a loose file (looseFileAsApiClip)
  // rather than a real organized clip — see handleAddToSong's "mark source as
  // added" step, which has no real clips row to PATCH back to in that case.
  const [addToSongSourceIsLoose, setAddToSongSourceIsLoose] = useState(false);
  const [destSongId, setDestSongId] = useState('');
  const [destInstrumentId, setDestInstrumentId] = useState('');
  const [destSectionId, setDestSectionId] = useState('');
  const [isAddingToSong, setIsAddingToSong] = useState(false);
  const [addToSongDuplicateError, setAddToSongDuplicateError] = useState<string | null>(null);

  const [promoteClip, setPromoteClip] = useState<ApiClip | null>(null);
  // Same purpose as addToSongSourceIsLoose, for the Promote to Song flow.
  const [promoteSourceIsLoose, setPromoteSourceIsLoose] = useState(false);
  const [promoteSongName, setPromoteSongName] = useState('');
  const [promoteInstrument, setPromoteInstrument] = useState('');
  const [promoteSection, setPromoteSection] = useState('');
  const [isPromoting, setIsPromoting] = useState(false);
  const [newInstrumentName, setNewInstrumentName] = useState('');
  const [newSectionName, setNewSectionName] = useState('');
  const [isAddInstrumentOpen, setIsAddInstrumentOpen] = useState(false);
  const [isAddSectionOpen, setIsAddSectionOpen] = useState(false);
  const [addInstrumentError, setAddInstrumentError] = useState<string | null>(null);
  const [addSectionError, setAddSectionError] = useState<string | null>(null);
  const pendingInstrumentIdRef = useRef<string | null>(null);
  const pendingSectionNameRef = useRef<string | null>(null);
  const pendingSectionIdRef = useRef<string | null>(null);
  const appliedSearchRef = useRef<string | null>(null);

  // Bumped when a Track / Section springs open mid-drag (SongsSpringLoadedRows) —
  // flashes the Sections / Files column, which live here in Dashboard() outside
  // that component.
  const [songsSectionsFlashNonce, setSongsSectionsFlashNonce] = useState(0);
  const [songsFilesFlashNonce, setSongsFilesFlashNonce] = useState(0);
  // Songs quick-browser: set the Track + Section selection and mirror it into the
  // URL, in the same shapes the Song-row, Track-row and Section-row clicks write.
  // Used directly to put a spring-loaded drag's starting selection back.
  const selectSongsTrackAndSection = (track: ApiTrack | null, section: ApiIdea | null) => {
    setSelectedInstrument(track); setSelectedSection(track ? section : null);
    if (selectedFile) {
      let s = `tab=files&filter=songs&songId=${selectedFile.id}`;
      if (track) s += `&instrumentId=${track.id}`;
      if (track && section) s += `&sectionId=${section.id}`;
      appliedSearchRef.current = s; setLocation(`/?${s}`);
    }
  };
  // Select a Track (clearing the Section) — shared by a Track-row click, an
  // assign-track drop and a spring-loaded Track.
  const selectSongsTrack = (track: ApiTrack) => selectSongsTrackAndSection(track, null);
  // Select a section of the selected Track — shared by a Section-row click, a
  // Finder drop on a Section row and a spring-loaded Section.
  const selectSongsSection = (idea: ApiIdea) => {
    setSelectedSection(idea);
    if (selectedFile && selectedInstrument) {
      const s = `tab=files&filter=songs&songId=${selectedFile.id}&instrumentId=${selectedInstrument.id}&sectionId=${idea.id}`;
      appliedSearchRef.current = s; setLocation(`/?${s}`);
    }
  };
  const appliedAlbumSearchRef = useRef<string | null>(null);
  const hasRestoredFromUrl = useRef<boolean>(false);
  const pendingNewIdeaIdRef = useRef<string | null>(null);

  // ── Finder file drops (useNativeFileDrop) ──────────────────────────────────
  // A Finder drop uploads immediately, no dialog (startDropUpload — progress and
  // Undo live in a toast), into the destination it was released on: Songs Tracks
  // column → song-level loose file; Track row / Sections background → loose file on
  // that Track; Section row / Files column → a clip in that section; Ideas Column 1
  // → band-wide; Idea row / Column 2 → that Idea. The drop selects the destination
  // now; nothing moves the selection when the upload finishes. Video files get an
  // "Extract audio" toast instead (extractAudio). The Library columns scroll on
  // their own, so no scrollPage.

  // Songs quick-browser Tracks column (Column 2) — song-level loose file, same as
  // that column's "Add Files" dropdown item.
  const handleTracksColumnFileDrop = (files: File[]) => {
    if (!selectedFile) {
      toast({
        title: 'Select a song first',
        description: 'Choose a song in the browser before dropping files.',
        variant: 'destructive',
      });
      return;
    }
    const dropped = takeDropFiles(files);
    if (!dropped) return;
    startDropUpload({
      files: dropped,
      destination: { kind: 'loose', songId: selectedFile.id, trackId: null },
      label: selectedFile.name,
      onExtractAudio: extractAudio.requestExtract,
    });
  };

  // Ideas shelf Column 1 (Ideas list) — band-wide unassigned loose file, same as
  // that column's "Upload Files" dropdown item.
  const handleIdeasColumnFileDrop = (files: File[]) => {
    const dropped = takeDropFiles(files);
    if (!dropped) return;
    startDropUpload({
      files: dropped,
      destination: { kind: 'band-loose' },
      label: 'Ideas',
      onExtractAudio: extractAudio.requestExtract,
    });
  };

  // Songs quick-browser Track row, or the Sections background for the selected
  // Track — a loose file on that Track, created in one server write.
  const handleSongsTrackFileDrop = (files: File[], track: ApiTrack) => {
    if (!selectedFile) return;
    const dropped = takeDropFiles(files);
    if (!dropped) return;
    startDropUpload({
      files: dropped,
      destination: { kind: 'loose', songId: selectedFile.id, trackId: track.id },
      label: track.name,
      onExtractAudio: extractAudio.requestExtract,
    });
    if (selectedInstrument?.id !== track.id) selectSongsTrack(track);
  };

  // Songs quick-browser Section row — a real clip in that section, like
  // Workspace's Section row. Selects the section, as the Workspace drop does.
  const handleSongsSectionFileDrop = (files: File[], idea: ApiIdea) => {
    if (!selectedFile || !selectedInstrument) return;
    const dropped = takeDropFiles(files);
    if (!dropped) return;
    startDropUpload({
      files: dropped,
      destination: { kind: 'placed', songId: selectedFile.id, ideaId: idea.id },
      label: `${selectedInstrument.name} › ${idea.sectionName}`,
      onExtractAudio: extractAudio.requestExtract,
    });
    selectSongsSection(idea);
  };

  // Ideas shelf: upload a drop into an Idea's hidden default Folder (ideas-row id
  // `ideaId`). The extract request carries the Idea's name so the dialog treats it
  // as idea-type.
  const uploadDropIntoIdea = (dropped: DroppedFiles, idea: Song, ideaId: string) => {
    startDropUpload({
      files: dropped,
      destination: { kind: 'placed', songId: idea.id, ideaId },
      label: idea.name,
      onExtractAudio: (r) => extractAudio.requestExtract({ ...r, ideaName: idea.name }),
    });
  };

  // Ideas shelf: resolve the Folder an upload into this Idea lands in, waiting for
  // the Idea's bucket if it isn't loaded yet (fetchQuery joins an in-flight fetch
  // and answers a cached one at once). Undefined if it can't be resolved.
  const resolveIdeaFolderId = async (
    idea: Song, pick: (bucket: ApiTrack[]) => ApiIdea | undefined,
  ): Promise<string | undefined> => {
    try {
      const bucket = await queryClient.fetchQuery<ApiTrack[]>({
        queryKey: bucketKeys.bucket(idea.id),
        queryFn: () => fetchBucket(idea.id),
      });
      return pick(bucket)?.id;
    } catch {
      return undefined;
    }
  };

  const [selectedAlbum, setSelectedAlbum] = useState<AlbumWithCount | null>(null);
  const [isAddAlbumOpen, setIsAddAlbumOpen] = useState(false);
  const [newAlbumName, setNewAlbumName] = useState('');
  const [addAlbumError, setAddAlbumError] = useState<string | null>(null);
  const [isRenameAlbumOpen, setIsRenameAlbumOpen] = useState(false);
  const [renameAlbumName, setRenameAlbumName] = useState('');
  const [renameAlbumError, setRenameAlbumError] = useState<string | null>(null);
  const [deleteAlbumId, setDeleteAlbumId] = useState<string | null>(null);
  const deleteAlbumButtonRef = useRef<HTMLButtonElement | null>(null);
  const [isAlbumSongPickerOpen, setIsAlbumSongPickerOpen] = useState(false);
  const [albumSongPickerSearch, setAlbumSongPickerSearch] = useState('');
  const [albumSongPickerSelected, setAlbumSongPickerSelected] = useState<Set<string>>(new Set());
  const [albumSongPickerAdding, setAlbumSongPickerAdding] = useState(false);

  const [showAllTasks, setShowAllTasks] = useState(false);
  const [songSearch, setSongSearch] = useState('');
  const [activityHeight, setActivityHeight] = useState<number | null>(null);
  const leftColRef = useRef<HTMLDivElement>(null);
  const hasMeasured = useRef(false);

  const { data: activityEvents = [] } = useQuery<ActivityEvent[]>({
    queryKey: ['activity'],
    queryFn: () => fetch('/api/activity').then(r => r.json()),
    refetchInterval: 10000,
  });

  // Greeting's "N new files since yesterday": clips created in the last 48h, counted on
  // the server so files whose feed row is hidden (organized / placed loose files) still
  // count. Under ['activity', …] so every existing ['activity'] invalidation refreshes it.
  const { data: newFilesData } = useQuery<{ count: number }>({
    queryKey: ['activity', 'new-files-count'],
    queryFn: async () => {
      const res = await fetch('/api/new-files-count');
      if (!res.ok) throw new Error('Failed to load new files count');
      return res.json();
    },
    refetchInterval: 10000,
  });

  const { toast } = useToast();

  const { data: fileBucket = [] } = useQuery<ApiTrack[]>({
    queryKey: bucketKeys.bucket(selectedFile?.id),
    queryFn: () => fetchBucket(selectedFile!.id),
    enabled: !!selectedFile && activeTab === 'files',
  });

  // Shared by the Ideas shelf and the Songs quick-browser — same query key/shape
  // both views already use for fileBucket above, just for loose_files instead.
  const { data: selectedFileLooseFiles = [] } = useQuery<ApiLooseFile[]>({
    queryKey: looseFileKeys.list(selectedFile?.id),
    queryFn: () => fetchLooseFiles(selectedFile!.id),
    enabled: !!selectedFile && activeTab === 'files' && (filesFilter === 'ideas' || filesFilter === 'songs'),
    ...liveCommentRefetch,
  });

  // Songs quick-browser: the selected Track's Track-scoped loose files, rendered
  // below the Section list in Column 3 — same query MediaBucket's Sections column uses.
  const { data: selectedTrackLooseFiles = [] } = useQuery<ApiLooseFile[]>({
    queryKey: looseFileKeys.byTrack(selectedInstrument?.id),
    queryFn: () => fetchTrackLooseFiles(selectedInstrument!.id),
    enabled: !!selectedInstrument && activeTab === 'files' && filesFilter === 'songs',
    ...liveCommentRefetch,
  });

  // Band-wide, unassigned loose files — Ideas shelf Column 1's "Upload Files".
  // Independent of any Idea selection: shown in Column 1 regardless of whether
  // selectedFile is set, since these files aren't scoped to any Idea at all.
  const { data: unassignedLooseFiles = [] } = useQuery<ApiLooseFile[]>({
    queryKey: looseFileKeys.unassigned(),
    queryFn: fetchUnassignedLooseFiles,
    enabled: activeTab === 'files' && filesFilter === 'ideas',
    ...liveCommentRefetch,
  });

  // One More Info / Add Note window for every loose file on this page (Songs
  // quick-browser rows, Ideas shelf rows, and the Ideas shelf preview card).
  const looseFileInfo = useLooseFileInfoWindow();
  const { data: viewedComments = {} } = useLastViewedComments();
  // previewLooseFile is a snapshot taken on click — resolve it against the live
  // lists so its notes badge (commentCount / latestCommentAt) stays current.
  const livePreviewLooseFile = previewLooseFile
    ? [...unassignedLooseFiles, ...selectedFileLooseFiles].find(lf => lf.id === previewLooseFile.id) ?? previewLooseFile
    : null;

  // Per-clip comment badges for the selected song's organized file cards (Ideas
  // shelf Files column, Songs quick-browser Versions column) — same query key
  // BucketClip/TimelineClip use, so the cache is shared with MediaBucket.
  const { data: clipCommentSummary = {} } = useQuery<ClipCommentSummary>({
    queryKey: ['clip-comment-summary', selectedFile?.id],
    queryFn: () => fetchClipCommentSummary(selectedFile!.id),
    enabled: !!selectedFile && activeTab === 'files' && (filesFilter === 'ideas' || filesFilter === 'songs'),
    ...liveCommentRefetch,
  });

  // Every way of opening an organized clip's More Info on this page goes through
  // here, so opening it always marks its notes read (as BucketClip/TimelineClip do).
  const openClipInfo = (clip: ApiClip, opts?: { focusNotes?: boolean; focusComments?: boolean }) => {
    markCommentsViewed(clip.id, queryClient);
    setInfoClip(clip);
    setInfoFocusNotes(!!opts?.focusNotes);
    setInfoFocusComments(!!opts?.focusComments);
  };

  // The CornerBadge for an organized clip card — null when the clip has no notes.
  const clipNotesBadge = (clip: ApiClip) => {
    const info = clipCommentSummary[clip.id];
    if (!info) return null;
    return (
      <CornerBadge
        variant="comment"
        corner="bottom-right"
        hasUnread={hasUnreadComments(info.latestOthersCommentAt, viewedComments[clip.id])}
        onClick={() => openClipInfo(clip, { focusComments: true })}
      />
    );
  };

  // Shared loose-file organize drag interaction (sensors, collision detection,
  // handleDragEnd, drag-preview overlay) — the single implementation also used by
  // Timeline.tsx/MediaBucket for the same interaction. One instance covers both the
  // Ideas shelf and the Songs quick-browser DndContexts below; each mounts its own
  // DndContext (unavoidable — they're different render trees) but sources
  // sensors/onDragStart/onDragEnd/collisionDetection from here instead of
  // reimplementing them. See use-loose-file-organize-dnd.ts.
  // Auto-select the destination after a drag-driven organize, matching every other
  // creation action's auto-select (Add Instrument, Add Section, new Idea, ...).
  // 'assign-track' (Songs quick-browser Track row / Sections background) selects the
  // destination Track and clears the Section; 'unassign-track' leaves selection
  // alone. Neither can fire from the Ideas shelf (it has no Track droppables).
  const looseFileOrganizeDnd = useLooseFileOrganizeDnd(selectedFile?.id, {
    onError: (msg) => console.error('[organizeLooseFile] error:', msg),
    onOrganized: (dest) => {
      if (dest.action === 'unassign-track') return;
      if (dest.action === 'assign-track') {
        if (filesFilter !== 'songs') return;
        // Selected directly from the loaded bucket rather than via
        // pendingInstrumentIdRef: an assign-track can leave the bucket response
        // structurally unchanged (e.g. hasLooseFiles was already true), in which
        // case the fileBucket effect never re-runs to consume the pending ref.
        // That effect still refreshes this snapshot whenever the bucket does change.
        const track = fileBucket.find(t => t.id === dest.trackId);
        if (track) selectSongsTrack(track);
        return;
      }
      if (filesFilter === 'ideas') {
        // Ideas are flat (one hidden track/section per idea) — the destination
        // that actually needs selecting is the idea itself, not selectedInstrument/
        // selectedSection (those auto-derive from selectedFile once its bucket
        // loads — see the fileBucket effect above). Resolve which idea-type song
        // owns this trackId from the already-loaded songs list.
        // Through selectIdea (declared below; only called after render) so the
        // URL follows the file too, same as a row click and move-to-idea.
        const idea = songs.find(s => s.type === 'idea' && s.defaultTrackId === dest.trackId);
        if (idea) selectIdea(idea);
      } else {
        // Songs quick-browser: same pendingInstrumentIdRef/pendingSectionNameRef
        // mechanism Add Instrument/Add Section already use, picked up by the
        // fileBucket effect once the organize's own invalidation refetches it.
        pendingInstrumentIdRef.current = dest.trackId;
        pendingSectionNameRef.current = dest.sectionName;
      }
    },
  });

  // Songs quick-browser: version (bucket-clip) moves to another section — Move A,
  // chained after the loose-file handler (which ignores versions). The view follows
  // the file through the same pending refs an organize uses, picked up by the
  // fileBucket effect once the move's own invalidation refetches the bucket.
  const versionMoveDnd = useVersionMoveDnd({
    onMoved: (dest) => {
      if (filesFilter !== 'songs') return;
      if (dest.kind === 'section') {
        pendingInstrumentIdRef.current = dest.trackId;
        pendingSectionNameRef.current = dest.sectionName;
        return;
      }
      // Moves C/D: select the track (no section) so its shelf shows the file —
      // directly, like an assign-track drop, since the track already exists in the
      // loaded bucket. Move B / "Remove from Section": selection stays as is.
      if (!dest.trackId) return;
      const track = fileBucket.find(t => t.id === dest.trackId);
      if (track) selectSongsTrack(track);
    },
  });
  // Songs quick-browser: version card "Remove" (soft remove, same as MediaBucket's
  // BucketClip). One instance here rather than per card, so its in-use dialog
  // survives the card unmounting (a spring, a live refetch, a selection change).
  // No selection change and no landing flash afterwards, same as MediaBucket.
  const removeVersion = useRemoveVersion();
  const handleSongsDragEnd = (event: DragEndEvent) => {
    // Read before the loose-file handler clears its drag-start snapshot.
    const drag = looseFileOrganizeDnd.resolveDrag(event);
    if (!looseFileOrganizeDnd.handleDragEnd(event)) versionMoveDnd.handleDragEnd(event, drag);
  };

  // Ideas shelf: select an Idea in Column 1 — the one path for both a row click and
  // the view following a file moved into another Idea.
  const selectIdea = (idea: Song) => {
    setSelectedFile(idea); setSelectedInstrument(null); setSelectedSection(null);
    setPreviewLooseFile(null);
    const s = `tab=files&filter=ideas&ideaId=${idea.id}`;
    appliedSearchRef.current = s; setLocation(`/?${s}`);
  };

  // Ideas shelf Idea row — upload into that Idea, selected or not. The row knows
  // only its hidden default Folder's (trackId, sectionName); the upload needs the
  // ideas-row id, so resolve it from the Idea's bucket first, then select the Idea
  // and start the upload. Nothing uploads if it can't be resolved.
  const handleIdeaRowFileDrop = async (files: File[], idea: Song) => {
    const dropped = takeDropFiles(files);
    if (!dropped) return;
    const destIdeaId = await resolveIdeaFolderId(idea, bucket =>
      bucket.find(t => t.id === idea.defaultTrackId)?.ideas.find(i => i.sectionName === idea.defaultSectionName));
    if (!destIdeaId) {
      toast({ title: 'Upload failed', description: `Couldn't open ${idea.name}.`, variant: 'destructive' });
      return;
    }
    selectIdea(idea);
    uploadDropIntoIdea(dropped, idea, destIdeaId);
  };

  const songsTracksColumnDrop = useNativeFileDrop({ onDrop: handleTracksColumnFileDrop });
  // No Track selected → catch and discard (no highlight, no toast).
  const songsSectionsColumnDrop = useNativeFileDrop({
    enabled: !!selectedFile && !!selectedInstrument,
    onDrop: (files) => { if (selectedInstrument) handleSongsTrackFileDrop(files, selectedInstrument); },
  });
  // Same destination as the selected Section row.
  const songsFilesColumnDrop = useNativeFileDrop({
    enabled: !!selectedSection,
    onDrop: (files) => { if (selectedSection) handleSongsSectionFileDrop(files, selectedSection); },
  });
  const ideasColumnDrop = useNativeFileDrop({ onDrop: handleIdeasColumnFileDrop });
  // While a loose-file preview shows, Column 2 is no destination: the drop is caught
  // (the browser never opens the file) but there's no highlight, upload or toast.
  // Songs quick-browser spring-loaded Track and Section rows. onOpenTrack selects
  // the Track exactly like a click (selectSongsTrack) and flashes the Sections
  // column; onOpenSection selects a section of it exactly like a click
  // (selectSongsSection) and flashes the Files column. A drag that ends without
  // moving/dropping the file puts the drag-start Track + Section (and URL) back.
  // One options object for both springs: the in-app (dnd-kit) one via
  // SongsSpringLoadedRows, the Finder-drag one via songsNativeHolds.
  const songsSpringOptions: SpringLoadedRowsOptions<SongsSpringSelection> = {
    selectedTrackId: selectedInstrument?.id ?? null,
    selectedSectionId: selectedSection?.id ?? null,
    onOpenTrack: (trackId) => {
      const track = fileBucket.find(t => t.id === trackId);
      if (track) { selectSongsTrack(track); setSongsSectionsFlashNonce(n => n + 1); }
    },
    onOpenSection: (ideaId) => {
      const idea = fileBucket.find(t => t.id === selectedInstrument?.id)?.ideas.find(i => i.id === ideaId);
      if (idea) { selectSongsSection(idea); setSongsFilesFlashNonce(n => n + 1); }
    },
    captureSelection: () => ({ trackId: selectedInstrument?.id ?? null, sectionId: selectedSection?.id ?? null }),
    restoreSelection: ({ trackId, sectionId }) => {
      const track = trackId ? fileBucket.find(t => t.id === trackId) ?? null : null;
      selectSongsTrackAndSection(track, track && sectionId ? track.ideas.find(i => i.id === sectionId) ?? null : null);
    },
  };
  const songsNativeHolds = useNativeSpringLoadedRows(songsSpringOptions);

  const ideaFilesColumnDrop = useNativeFileDrop({
    enabled: !!selectedFile && !previewLooseFile,
    onDrop: (files) => {
      if (!selectedFile) return;
      const idea = selectedFile;
      const dropped = takeDropFiles(files);
      if (!dropped) return;
      // The selected Idea's hidden default Folder. selectedSection is null while the
      // Idea's bucket loads (right after selecting it): wait for the bucket and pick
      // the Folder the same way the ideas auto-select effect does.
      if (selectedSection) { uploadDropIntoIdea(dropped, idea, selectedSection.id); return; }
      void resolveIdeaFolderId(idea, bucket => bucket[0]?.ideas[0]).then(destIdeaId => {
        if (!destIdeaId) {
          toast({ title: 'Upload failed', description: `Couldn't open ${idea.name}.`, variant: 'destructive' });
          return;
        }
        uploadDropIntoIdea(dropped, idea, destIdeaId);
      });
    },
  });

  // Ideas shelf: show a band-wide loose file (Column 1) as the preview — clicking
  // one, or the file a make-loose just produced. The mirror of selectIdea: a loose
  // file belongs to no Idea, so the Idea selection and the URL's ideaId are cleared
  // too, keeping the highlight, the state and the URL in agreement. Column 2 then
  // has no upload/drop destination of its own (see its native drop handlers).
  // null clears everything — nothing previewed, no Idea selected (Column 1 blank
  // click, Finder-style deselect; same end state as closing a band-wide preview).
  const previewBandLooseFile = (lf: ApiLooseFile | null) => {
    setPreviewLooseFile(lf);
    setSelectedFile(null); setSelectedInstrument(null); setSelectedSection(null);
    const s = 'tab=files&filter=ideas';
    appliedSearchRef.current = s; setLocation(`/?${s}`);
  };

  // Ideas shelf: drag an organized clip from Column 2 onto another Idea row to move
  // it there. Runs alongside looseFileOrganizeDnd in the same DndContext — that hook
  // ignores this payload type, and this one ignores loose files.
  const [activeIdeaClip, setActiveIdeaClip] = useState<ApiClip | null>(null);
  const moveClipToIdea = useMoveClipToIdea({
    onSuccess: (_clip, vars) => {
      // The view follows the file into its new Idea.
      const dest = songs.find(s => s.id === vars.destSongId);
      if (dest) selectIdea(dest);
    },
    onError: (msg) => {
      console.error('[moveClipToIdea] error:', msg);
      toast({ title: 'Failed to move file', description: msg, variant: 'destructive' });
    },
  });
  // Ideas shelf: drop an organized clip on Column 1's open space to make it a
  // band-wide loose file again. The new loose file is highlighted in Column 1 and
  // previewed in Column 2 — the view follows the file.
  const makeClipLoose = useMakeClipLoose({
    onSuccess: (looseFile) => previewBandLooseFile(looseFile),
    onError: (msg) => {
      console.error('[makeClipLoose] error:', msg);
      toast({ title: 'Failed to move file out', description: msg, variant: 'destructive' });
    },
  });
  // Shared by the Column 1 background drop and the card's "Remove from Idea" item.
  const makeIdeaClipLoose = (clipId: string, sourceSongId: string) =>
    makeClipLoose.mutate({ clipId, sourceSongId });
  // Ideas shelf card "Delete": permanent, no confirmation. The selected Idea stays
  // selected — the card just disappears from its list.
  const deleteIdeaClip = useDeleteIdeaClip({
    onError: (msg) => {
      console.error('[deleteIdeaClip] error:', msg);
      toast({ title: 'Failed to delete file', description: msg, variant: 'destructive' });
    },
  });
  const handleIdeaClipDragStart = (event: DragStartEvent) => {
    const data = event.active.data.current as { type?: string; clip?: ApiClip } | undefined;
    setActiveIdeaClip(data?.type === IDEA_CLIP_DRAG_TYPE && data.clip ? data.clip : null);
  };
  const handleIdeaClipDragEnd = (event: DragEndEvent) => {
    setActiveIdeaClip(null);
    const { active, over } = event;
    const data = active.data.current as { type?: string; clip?: ApiClip; sourceSongId?: string } | undefined;
    if (data?.type !== IDEA_CLIP_DRAG_TYPE || !data.clip || !data.sourceSongId || !over) return;
    if (String(over.id).startsWith(IDEAS_SHELF_BACKGROUND_DROP_PREFIX)) {
      makeIdeaClipLoose(data.clip.id, data.sourceSongId);
      return;
    }
    // Only an Idea row carries ideaSongId; Column 2 itself (the file's own
    // container) doesn't, so a drop there is a no-op.
    const destSongId = (over.data.current as { ideaSongId?: string } | undefined)?.ideaSongId;
    // Dropping back onto the file's own Idea row is a cancel — no request, no toast.
    if (!destSongId || destSongId === data.sourceSongId) return;
    moveClipToIdea.mutate({ clipId: data.clip.id, sourceSongId: data.sourceSongId, destSongId });
  };

  const { data: destBucket = [] } = useQuery<ApiTrack[]>({
    queryKey: bucketKeys.bucket(destSongId),
    queryFn: () => fetchBucket(destSongId),
    enabled: !!destSongId && !!addToSongClip,
  });

  const { data: albumList = [] } = useQuery<AlbumWithCount[]>({
    queryKey: ['albums'],
    queryFn: () => fetch('/api/albums').then(r => r.json()),
    enabled: activeTab === 'files',
  });

  const { data: albumSongList = [] } = useQuery<Song[]>({
    queryKey: ['album-songs', selectedAlbum?.id],
    queryFn: () => fetch(`/api/albums/${selectedAlbum!.id}/songs`).then(r => r.json()),
    enabled: !!selectedAlbum && filesFilter === 'albums',
  });

  const { data: memberships = [] } = useQuery<AlbumMembership[]>({
    queryKey: ['album-memberships'],
    queryFn: () => fetch('/api/album-memberships').then(r => r.json()),
    enabled: activeTab === 'files',
  });

  // Sync selectedInstrument/selectedSection from fresh bucket data; also handles
  // pending auto-selection after instrument or section creation.
  //
  // Idea-type songs have no Folder-selection UI at all (see ensureIdeaDefaultFolder
  // on the server) — selectedInstrument/selectedSection are auto-derived from the
  // single default track/idea every idea-type song has, rather than set by a click.
  // Kept as the same state variables (not a separate derived value) so every existing
  // downstream consumer (UploadModal's defaultIdeaId, the organize drop zone) keeps
  // working unchanged.
  useEffect(() => {
    if (filesFilter === 'ideas') {
      const defaultTrack = fileBucket[0] ?? null;
      setSelectedInstrument(defaultTrack);
      setSelectedSection(defaultTrack?.ideas[0] ?? null);
      return;
    }
    if (pendingInstrumentIdRef.current) {
      const found = fileBucket.find(t => t.id === pendingInstrumentIdRef.current);
      if (found) {
        pendingInstrumentIdRef.current = null;
        setSelectedInstrument(found);
        if (pendingSectionIdRef.current) {
          const idea = found.ideas.find(i => i.id === pendingSectionIdRef.current);
          pendingSectionIdRef.current = null;
          setSelectedSection(idea ?? null);
        } else if (pendingSectionNameRef.current) {
          // Organize's destination is a (trackId, sectionName) pair, not an idea
          // id — resolve by name within the now-resolved track. Only reached when
          // pendingSectionIdRef wasn't set, so this doesn't change behavior for the
          // Add Section flow below (which always sets an id).
          const idea = found.ideas.find(i => i.sectionName === pendingSectionNameRef.current);
          pendingSectionNameRef.current = null;
          setSelectedSection(idea ?? null);
        } else {
          setSelectedSection(null);
        }
        return;
      }
    }
    if (pendingSectionNameRef.current) {
      const trackToSearch = selectedInstrument
        ? fileBucket.find(t => t.id === selectedInstrument.id)
        : null;
      if (trackToSearch) {
        const newIdea = trackToSearch.ideas.find(i => i.sectionName === pendingSectionNameRef.current);
        if (newIdea) {
          pendingSectionNameRef.current = null;
          setSelectedInstrument(trackToSearch);
          setSelectedSection(newIdea);
          return;
        }
      }
    }
    if (!selectedInstrument) return;
    const freshTrack = fileBucket.find(t => t.id === selectedInstrument.id);
    if (!freshTrack) return;
    setSelectedInstrument(freshTrack);
    if (selectedSection) {
      const freshIdea = freshTrack.ideas.find(i => i.id === selectedSection.id);
      if (freshIdea) setSelectedSection(freshIdea);
    }
  }, [fileBucket]);

  // Measure the left column height once after songs first load, then never again.
  useEffect(() => {
    if (hasMeasured.current || !leftColRef.current || songs.length === 0) return;
    hasMeasured.current = true;
    setActivityHeight(leftColRef.current.getBoundingClientRect().height);
  }, [songs.length, allTasks.length]);

  useEffect(() => {
    if (!songs.length || appliedSearchRef.current === search) return;
    const params = new URLSearchParams(search);
    if (params.get('tab') !== 'files') return;
    appliedSearchRef.current = search;
    // activeTab and filesFilter are now derived from URL params — no setState needed here
    const filter = params.get('filter');
    if (filter === 'ideas') {
      const ideaId = params.get('ideaId');
      if (ideaId) {
        const idea = songs.find(s => s.id === ideaId);
        if (idea) {
          setSelectedFile(idea);
          setSelectedInstrument(null);
          setSelectedSection(null);
          hasRestoredFromUrl.current = true;
        }
        // if idea not found yet (query hasn't refetched), leave hasRestoredFromUrl false
        // so the retry effect below can select it once songs updates
      }
      // no ideaId in params: leave hasRestoredFromUrl false so the retry effect can fire
      // if setLocation adds an ideaId after mount (e.g. immediately after idea creation)
    } else {
      const songId = params.get('songId');
      if (songId) {
        const song = songs.find(s => s.id === songId);
        if (song) {
          setSelectedFile(song);
          setSelectedInstrument(null);
          setSelectedSection(null);
          if (!hasRestoredFromUrl.current) {
            const instrumentId = params.get('instrumentId');
            const sectionId = params.get('sectionId');
            if (instrumentId) pendingInstrumentIdRef.current = instrumentId;
            if (sectionId) pendingSectionIdRef.current = sectionId;
          }
          hasRestoredFromUrl.current = true;
        }
      }
      // no songId in params: leave hasRestoredFromUrl false for the same reason
    }
  }, [songs, search]);

  // Retry idea auto-selection after songs query refetches with the newly created idea.
  // The effect above sets appliedSearchRef immediately but leaves hasRestoredFromUrl false
  // when the idea isn't in the list yet (race between navigation and query invalidation).
  useEffect(() => {
    if (hasRestoredFromUrl.current) return;
    const params = new URLSearchParams(search);
    if (params.get('tab') !== 'files' || params.get('filter') !== 'ideas') return;
    const ideaId = params.get('ideaId');
    if (!ideaId || !songs.length) return;
    const ideas = songs.filter(s => s.type === 'idea');
    const idea = ideas.find(s => s.id === ideaId);
    if (!idea) return;
    setSelectedFile(idea);
    setSelectedInstrument(null);
    setSelectedSection(null);
    hasRestoredFromUrl.current = true;
  }, [songs]);

  // Direct selection path for newly created ideas — bypasses URL restoration entirely.
  // Sets pendingNewIdeaIdRef in onSuccess, then picks up the idea here once songs refetches.
  useEffect(() => {
    if (!pendingNewIdeaIdRef.current || !songs.length) return;
    const idea = songs.find(s => s.type === 'idea' && s.id === pendingNewIdeaIdRef.current);
    if (!idea) return;
    setSelectedFile(idea);
    setSelectedInstrument(null);
    setSelectedSection(null);
    pendingNewIdeaIdRef.current = null;
  }, [songs]);

  // Album URL-state restoration — mirrors the songs/ideas pattern with a separate ref so it
  // isn't pre-empted by the [songs, search] effect setting appliedSearchRef for all file tabs.
  useEffect(() => {
    if (!albumList.length || appliedAlbumSearchRef.current === search) return;
    const params = new URLSearchParams(search);
    if (params.get('tab') !== 'files' || params.get('filter') !== 'albums') return;
    appliedAlbumSearchRef.current = search;
    const albumId = params.get('albumId');
    if (albumId) {
      const album = albumList.find(a => a.id === albumId);
      setSelectedAlbum(album ?? null);
    }
  }, [albumList, search]);

  // Persist the active tab to localStorage whenever it changes.
  useEffect(() => {
    localStorage.setItem('patchbay-last-home-tab', activeTab);
  }, [activeTab]);

  const CURRENT_USER = user?.username ?? '';

  // A task whose section is hidden for its track (sectionHidden) isn't real work: left
  // out of My Tasks (and so the overdue / due-soon counts) and the progress counts below.
  const liveTasks = allTasks.filter(t => !t.sectionHidden);
  const activeTasks = sortByDueDate(
    liveTasks.filter(t =>
      (t.status === 'todo' || t.status === 'in-progress') &&
      t.assignee.toLowerCase() === CURRENT_USER.toLowerCase()
    )
  );
  const visibleTasks = showAllTasks ? activeTasks : activeTasks.slice(0, 5);

  const greetingMain = (() => {
    const h = new Date().getHours();
    const name = capitalize(user?.username ?? '');
    if (h >= 5 && h < 12) return `Good morning, ${name}.`;
    if (h >= 12 && h < 17) return `Good afternoon, ${name}.`;
    if (h >= 17 && h < 21) return `Good evening, ${name}.`;
    return `Hey ${name}.`;
  })();

  const greetingFlavor = (() => {
    const h = new Date().getHours();
    if (h >= 5 && h < 12) return "Let's make something.";
    if (h >= 12 && h < 17) return "The band's waiting.";
    if (h >= 17 && h < 21) return "Let's get loud.";
    return "Those riffs aren't going to record themselves.";
  })();

  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const sevenDaysFromNow = new Date(today.getTime() + 7 * 24 * 60 * 60 * 1000);
  const overdueCount = activeTasks.filter(t => t.dueDate && parseLocalDate(t.dueDate) < today).length;
  const dueSoonCount = overdueCount === 0
    ? activeTasks.filter(t => t.dueDate && parseLocalDate(t.dueDate) >= today && parseLocalDate(t.dueDate) <= sevenDaysFromNow).length
    : 0;
  const newFilesCount = newFilesData?.count ?? 0;
  const clauseA = overdueCount > 0
    ? `${overdueCount} overdue task${overdueCount === 1 ? '' : 's'}`
    : dueSoonCount > 0
      ? `${dueSoonCount} task${dueSoonCount === 1 ? '' : 's'} due this week`
      : null;
  const clauseB = newFilesCount > 0
    ? `${newFilesCount} new file${newFilesCount === 1 ? '' : 's'} since yesterday`
    : null;
  const statusSublineNode: React.ReactNode = (() => {
    if (!clauseA && !clauseB) return null;
    return (
      <>
        {clauseA && <span className="text-primary font-semibold">{clauseA}</span>}
        {clauseA && clauseB && ' and '}
        {clauseB && <span className="text-primary font-semibold">{clauseB}</span>}
        {'.'}
      </>
    );
  })();

  const taskCountsBySong = liveTasks.reduce<Record<string, { completed: number; total: number }>>((acc, t) => {
    if (!acc[t.songId]) acc[t.songId] = { completed: 0, total: 0 };
    acc[t.songId].total += 1;
    if (t.status === 'complete' || t.status === 'will-not-play') acc[t.songId].completed += 1;
    return acc;
  }, {});

  const realSongs = songs.filter(s => s.type === 'song' || !s.type);
  const isNewBand = !isLoading && realSongs.length === 0 && activityEvents.length === 0;

  const filteredFiles = songs
    .filter(s => filesFilter === 'songs' ? (s.type === 'song' || !s.type) : s.type === 'idea')
    .sort((a, b) => {
      if (filesSort === 'name-asc') return a.name.localeCompare(b.name);
      if (filesSort === 'name-desc') return b.name.localeCompare(a.name);
      // Ideas sort by createdAt so newly created ideas always appear at the top.
      // Songs sort by updatedAt to surface recently active projects first.
      const dateKey = filesFilter === 'ideas' ? 'createdAt' : 'updatedAt';
      return new Date(b[dateKey]).getTime() - new Date(a[dateKey]).getTime();
    });

  const createSong = useMutation({
    mutationFn: async (vars: { name: string; bpm: number | null; sections: string[]; instruments: string[] }) => {
      const res = await fetch('/api/songs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(vars),
      });
      if (!res.ok) throw new Error('Failed to create song');
      return res.json() as Promise<Song>;
    },
    onSuccess: (song) => {
      queryClient.invalidateQueries({ queryKey: ['songs'] });
      queryClient.invalidateQueries({ queryKey: ['all-tasks'] });
      queryClient.invalidateQueries({ queryKey: ['activity'] });
      closeModal();
      toast({ description: `Song '${song.name}' created` });
      if (createSongSource === 'browser') {
        setSelectedFile(song);
        setSelectedInstrument(null);
        setSelectedSection(null);
        const s = `tab=files&filter=songs&songId=${song.id}`;
        appliedSearchRef.current = s;
        setLocation(`/?${s}`);
      } else {
        setLocation(`/songs/${song.id}`);
      }
    },
  });

  const createIdea = useMutation({
    mutationFn: async () => {
      const res = await fetch('/api/songs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: newIdeaName.trim(), type: 'idea', sections: [] }),
      });
      if (!res.ok) throw new Error('Failed to create idea');
      return res.json() as Promise<Song>;
    },
    onSuccess: (newIdea) => {
      pendingNewIdeaIdRef.current = newIdea.id;
      queryClient.invalidateQueries({ queryKey: ['songs'] });
      queryClient.invalidateQueries({ queryKey: ['activity'] });
      setIsNewIdeaOpen(false);
      setNewIdeaName('');
      toast({ description: `Idea '${newIdea.name}' created` });
      setLocation(`/?tab=files&filter=ideas&ideaId=${newIdea.id}`);
    },
  });

  const [songToDelete, setSongToDelete] = useState<Song | null>(null);
  const deleteSongButtonRef = useRef<HTMLButtonElement | null>(null);

  const deleteSong = useMutation({
    mutationFn: (id: string) =>
      fetch(`/api/songs/${id}`, { method: 'DELETE' }).then(r => {
        if (!r.ok) throw new Error('Delete failed');
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['songs'] });
      queryClient.invalidateQueries({ queryKey: ['activity'] });
      setSongToDelete(null);
    },
  });

  // Library right-click "Delete Idea" (Ideas shelf) / "Delete Song" (Songs column).
  // Reuses deleteSong above; the Home "Your Songs" ⋯ Delete keeps its own dialog.
  // The item outlives the dialog's open state so its text doesn't change while the
  // dialog animates out; it's cleared once the delete settles.
  const [libraryItemToDelete, setLibraryItemToDelete] = useState<Song | null>(null);
  const [isLibraryDeleteOpen, setIsLibraryDeleteOpen] = useState(false);
  const openLibraryDelete = (item: Song) => { setLibraryItemToDelete(item); setIsLibraryDeleteOpen(true); };
  const deleteLibraryItemButtonRef = useRef<HTMLButtonElement | null>(null);
  // The Idea's active file count, for the confirmation. Same key the shelf uses when
  // the Idea is selected, so a selected Idea's count is already cached.
  const { data: libraryDeleteBucket } = useQuery<ApiTrack[]>({
    queryKey: bucketKeys.bucket(libraryItemToDelete?.id),
    queryFn: () => fetchBucket(libraryItemToDelete!.id),
    enabled: libraryItemToDelete?.type === 'idea',
  });
  const libraryDeleteIdeaFileCount = libraryDeleteBucket
    ?.reduce((n, t) => n + t.ideas.reduce((m, i) => m + i.clips.length, 0), 0);

  const confirmLibraryDelete = () => {
    const item = libraryItemToDelete;
    if (!item) return;
    const isIdea = item.type === 'idea';
    deleteSong.mutate(item.id, {
      onSettled: () => setLibraryItemToDelete(prev => (prev?.id === item.id ? null : prev)),
      onSuccess: () => {
        if (selectedFile?.id === item.id) {
          setSelectedFile(null); setSelectedInstrument(null); setSelectedSection(null);
          const s = `tab=files&filter=${isIdea ? 'ideas' : 'songs'}`;
          appliedSearchRef.current = s; setLocation(`/?${s}`);
        }
        // The deleted song's own lists would only refetch into a 404 — drop them.
        queryClient.removeQueries({ queryKey: bucketKeys.bucket(item.id) });
        queryClient.removeQueries({ queryKey: looseFileKeys.list(item.id) });
        queryClient.invalidateQueries({ queryKey: bucketKeys.all() });
        queryClient.invalidateQueries({ queryKey: looseFileKeys.all() });
        queryClient.invalidateQueries({ queryKey: ['all-tasks'] });
        queryClient.invalidateQueries({ queryKey: ['albums'] });
        queryClient.invalidateQueries({ queryKey: ['album-songs'] });
        queryClient.invalidateQueries({ queryKey: ['album-memberships'] });
      },
      onError: (err) => {
        toast({
          variant: 'destructive',
          title: `Couldn't delete ${isIdea ? 'Idea' : 'song'}`,
          description: err instanceof Error ? err.message : String(err),
        });
      },
    });
  };

  const markFinalMutation = useMutation({
    mutationFn: async (clipId: string) => {
      const res = await fetch(`/api/clips/${clipId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isFinal: true, author: user?.username ?? 'Unknown' }),
      });
      if (!res.ok) throw new Error('Failed to mark as final');
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: bucketKeys.bucket(selectedFile?.id) });
      queryClient.invalidateQueries({ queryKey: ['activity'] });
    },
  });

  const { data: dashboardHiddenTracks = [] } = useQuery<{ id: string; name: string }[]>({
    queryKey: bucketKeys.hiddenTracks(selectedFile?.id),
    queryFn: () => fetch(`/api/songs/${selectedFile!.id}/hidden-tracks`).then(r => r.json()),
    enabled: isAddInstrumentOpen && !!selectedFile?.id,
    refetchOnMount: true,
    refetchOnWindowFocus: false,
  });

  // Songs quick-browser: the selected Track's hidden sections, for Add Section's
  // restore list — same query MediaBucket uses.
  const { data: dashboardHiddenIdeas = [] } = useQuery<{ id: string; sectionName: string }[]>({
    queryKey: bucketKeys.hiddenIdeas(selectedInstrument?.id),
    queryFn: () => fetch(`/api/tracks/${selectedInstrument!.id}/hidden-ideas`).then(r => r.json()),
    enabled: isAddSectionOpen && !!selectedInstrument?.id && filesFilter === 'songs',
  });

  const restoreTrackSongMutation = useRestoreTrack(selectedFile?.id ?? '', {
    onSuccess: () => setIsAddInstrumentOpen(false),
    onError: (msg) => setAddInstrumentError(msg),
  });
  // Per-track: brings the section back for the selected track only (the hidden list
  // is that track's).
  const restoreSectionSongMutation = useRestoreSection(selectedFile?.id ?? '', {
    onSuccess: () => setIsAddSectionOpen(false),
    onError: (msg) => setAddSectionError(msg),
  });

  // Songs quick-browser: right-click Remove Track / Remove Section. Same hooks as
  // MediaBucket, but confirmed first (Library only) — the removal also deletes the
  // row's timeline copies, and there's no timeline on screen here. The target
  // outlives the dialog's open state so its text doesn't change while it animates
  // out. Selection is cleared only when the removed row is the selected one.
  const [removeTrackTarget, setRemoveTrackTarget] = useState<ApiTrack | null>(null);
  const [isRemoveTrackOpen, setIsRemoveTrackOpen] = useState(false);
  const removeTrackButtonRef = useRef<HTMLButtonElement | null>(null);
  const [removeSectionTarget, setRemoveSectionTarget] = useState<{ idea: ApiIdea; trackName: string } | null>(null);
  const [isRemoveSectionOpen, setIsRemoveSectionOpen] = useState(false);
  const removeSectionButtonRef = useRef<HTMLButtonElement | null>(null);
  const deleteTrackSongMutation = useDeleteTrack(selectedFile?.id ?? '');
  const hideIdeaSongMutation = useHideIdea(selectedFile?.id ?? '', selectedInstrument?.id);

  const confirmRemoveTrack = () => {
    const track = removeTrackTarget;
    if (!track) return;
    deleteTrackSongMutation.mutate(track.id, {
      onSuccess: () => {
        if (selectedInstrument?.id === track.id) selectSongsTrackAndSection(null, null);
        setIsRemoveTrackOpen(false);
      },
      onError: (err) => {
        toast({ variant: 'destructive', title: 'Failed to remove track', description: err.message });
      },
    });
  };

  const confirmRemoveSection = () => {
    const target = removeSectionTarget;
    if (!target) return;
    hideIdeaSongMutation.mutate(target.idea.id, {
      onSuccess: () => {
        if (selectedSection?.id === target.idea.id) selectSongsTrackAndSection(selectedInstrument, null);
        setIsRemoveSectionOpen(false);
      },
      onError: (err) => {
        toast({ variant: 'destructive', title: 'Failed to remove section', description: err.message });
      },
    });
  };

  const addInstrumentSongMutation = useAddInstrument(selectedFile?.id, {
    onCreated: (newTrack) => {
      pendingInstrumentIdRef.current = newTrack.id;
      setIsAddInstrumentOpen(false);
      setNewInstrumentName('');
    },
    onError: (msg) => setAddInstrumentError(msg),
  });

  const addSectionSongMutation = useAddSection(selectedFile?.id, fileBucket, {
    onCreated: (sectionName) => {
      pendingSectionNameRef.current = sectionName;
      setIsAddSectionOpen(false);
      setNewSectionName('');
    },
    onError: (msg) => setAddSectionError(msg),
  });

  // Backs the loose-file preview's combined context menu Delete item (the
  // preview isn't a LooseFileRow, so it can't use LooseFileContextMenu directly —
  // Delete here is one item among several in IdeaFileContextMenu, not its own
  // wrapping ContextMenu). Same mutation, same no-confirmation behavior.
  const deletePreviewLooseFile = useDeleteLooseFile({
    onError: (msg) => console.error('[deleteLooseFile] error:', msg),
  });

  const closeAddToSongModal = () => {
    setAddToSongClip(null);
    setAddToSongSourceIsLoose(false);
    setDestSongId('');
    setDestInstrumentId('');
    setDestSectionId('');
    setIsAddingToSong(false);
    setAddToSongDuplicateError(null);
  };

  const closePromoteModal = () => {
    setPromoteClip(null);
    setPromoteSourceIsLoose(false);
    setPromoteSongName('');
    setPromoteInstrument('');
    setPromoteSection('');
  };

  const handlePromoteToSong = async () => {
    if (!promoteClip?.src || !promoteInstrument || !promoteSection || !promoteSongName.trim()) return;
    setIsPromoting(true);
    try {
      const songRes = await fetch('/api/songs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: promoteSongName.trim(),
          // Clamped: a default saved before the 20–300 limit would now be refused.
          bpm: clampSongBpm(settings?.defaultBpm ?? 120) ?? 120,
          sections: settings?.defaultSections ?? DEFAULT_SECTIONS,
          instruments: settings?.defaultInstruments ?? DEFAULT_INSTRUMENTS,
          type: 'song',
        }),
      });
      if (!songRes.ok) throw new Error('Failed to create song');
      const newSong = await songRes.json();

      const bucket = await fetchBucket(newSong.id);

      const destTrack = bucket.find(t => t.name === promoteInstrument);
      const destIdea = destTrack?.ideas?.find(i => i.sectionName === promoteSection);
      if (!destTrack || !destIdea) throw new Error('Could not find instrument/section in new song');

      const fileRes = await fetch(promoteClip.src!);
      if (!fileRes.ok) throw new Error('Failed to fetch source file');
      const blob = await fileRes.blob();
      const originalFileName = (promoteClip.metadata as any)?.originalFileName ?? promoteClip.name;
      const file = new File([blob], originalFileName, { type: blob.type || 'audio/mpeg' });

      const fd = new FormData();
      fd.append('file', file);
      fd.append('instrument', destTrack.name);
      fd.append('section', destIdea.sectionName);
      fd.append('ideaId', destIdea.id);

      const uploadRes = await fetch('/api/upload', { method: 'POST', body: fd });
      if (!uploadRes.ok) throw new Error('Upload failed');
      const up = await uploadRes.json();

      const newClipId = crypto.randomUUID();
      const clipName = `${destTrack.name} ${destIdea.sectionName} V1`;
      const clipRes = await fetch(`/api/ideas/${destIdea.id}/clips`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: newClipId,
          name: clipName,
          type: 'audio',
          color: destTrack.color ?? 'hsl(var(--primary))',
          start: 0,
          duration: up.duration,
          src: up.url,
          isFinal: false,
          active: true,
          sectionName: destIdea.sectionName,
          metadata: {
            format: up.format, originalFileName: up.originalFileName,
            uploadedBy: up.uploadedBy, uploadedDate: up.uploadedDate,
            sampleRate: up.sampleRate, bitDepth: up.bitDepth,
            channels: up.channels || 'Stereo',
            peakLevel: '', description: '',
            ...carriedMusicalMetadata(promoteClip.metadata),
          },
        }),
      });
      if (!clipRes.ok) throw new Error('Failed to create clip record');

      // Carry the source's notes onto the copy — exactly once (copy-from is not
      // idempotent), and a failure doesn't undo the file copy that already succeeded.
      const notesCopied = await copyNotesToClip(newClipId, { kind: promoteSourceIsLoose ? 'loose' : 'clip', id: promoteClip.id });

      const sourceClipId = promoteClip.id;
      const sourceFileId = selectedFile?.id;
      // Same reasoning as handleAddToSong: a loose-file source has no real `clips`
      // row for this PATCH to target, and no addedToSongs pill to update locally.
      if (!promoteSourceIsLoose) {
        const currentAddedTo = promoteClip.addedToSongs ?? [];
        const newAddedToSongs = [
          ...currentAddedTo,
          { songId: newSong.id, songName: newSong.name, instrument: destTrack.name, section: destIdea.sectionName },
        ];
        await fetch(`/api/clips/${sourceClipId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ addedToSongs: newAddedToSongs }),
        });

        setSelectedInstrument(prev => {
          if (!prev) return prev;
          return {
            ...prev,
            ideas: prev.ideas.map(idea => ({
              ...idea,
              clips: idea.clips.map(c =>
                c.id === sourceClipId ? { ...c, addedToSongs: newAddedToSongs } : c
              ),
            })),
          };
        });
      }

      queryClient.invalidateQueries({ queryKey: bucketKeys.bucket(sourceFileId) });
      queryClient.invalidateQueries({ queryKey: ['songs'] });
      queryClient.invalidateQueries({ queryKey: ['activity'] });

      const instrName = destTrack.name;
      const sectName = destIdea.sectionName;
      const navSongId = newSong.id;
      const songName = newSong.name;

      closePromoteModal();

      toast({
        title: `Promoted to ${songName} — ${instrName} · ${sectName}`,
        description: notesCopied ? undefined : NOTES_NOT_COPIED,
        action: (
          <ToastAction
            altText="Open Workspace"
            className="bg-primary text-black border-primary hover:bg-primary/90 font-bold text-xs"
            onClick={() => setLocation(`/songs/${navSongId}/workspace?instrument=${encodeURIComponent(instrName)}&section=${encodeURIComponent(sectName)}&file=${encodeURIComponent(newClipId)}`)}
          >
            Open Workspace →
          </ToastAction>
        ),
      });
    } catch (err) {
      toast({ variant: 'destructive', title: 'Failed to promote to song', description: (err as Error).message });
    } finally {
      setIsPromoting(false);
    }
  };

  const handleAddToSong = async () => {
    if (!addToSongClip?.src || !destSectionId) return;
    const destTrack = destBucket.find(t => t.ideas.some(i => i.id === destSectionId));
    const destIdea = destBucket.flatMap(t => t.ideas).find(i => i.id === destSectionId);
    const destSong = songs.find(s => s.id === destSongId);
    if (!destTrack || !destIdea || !destSong) return;

    // Capture source ID before any awaits so it stays stable through the async chain
    const sourceClipId = addToSongClip.id;
    const sourceFileId = selectedFile?.id;

    // Duplicate check: reject if destination already contains a clip with the same originalFileName
    const sourceOriginalFilename = (addToSongClip.metadata as { originalFileName?: string } | undefined)?.originalFileName;
    if (sourceOriginalFilename) {
      const dup = destIdea.clips.find(c => {
        const m = c.metadata as { originalFileName?: string } | undefined;
        return m?.originalFileName === sourceOriginalFilename;
      });
      if (dup) {
        setAddToSongDuplicateError(
          `This file was already added as '${dup.name}' in ${destTrack.name} · ${destIdea.sectionName} of ${destSong.name}`
        );
        return;
      }
    }

    setIsAddingToSong(true);
    setAddToSongDuplicateError(null);
    try {
      // Fetch the source file and re-upload it to the destination
      const fileRes = await fetch(addToSongClip.src);
      if (!fileRes.ok) throw new Error('Failed to fetch source file');
      const blob = await fileRes.blob();
      const origName = sourceOriginalFilename ?? addToSongClip.name;
      const file = new File([blob], origName, { type: blob.type || 'audio/mpeg' });

      const fd = new FormData();
      fd.append('file', file);
      fd.append('instrument', destTrack.name);
      fd.append('section', destIdea.sectionName);
      fd.append('ideaId', destSectionId);

      const uploadRes = await fetch('/api/upload', { method: 'POST', body: fd });
      if (!uploadRes.ok) throw new Error('Upload failed');
      const up = await uploadRes.json();

      const versionNum = destIdea.clips.length + 1;
      const clipName = `${destTrack.name} ${destIdea.sectionName} V${versionNum}`;
      const newClipId = crypto.randomUUID();

      const clipRes = await fetch(`/api/ideas/${destSectionId}/clips`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: newClipId,
          name: clipName,
          type: 'audio',
          color: destTrack.color ?? 'hsl(var(--primary))',
          start: 0,
          duration: up.duration,
          src: up.url,
          isFinal: false,
          active: true,
          sectionName: destIdea.sectionName,
          metadata: {
            format: up.format, originalFileName: up.originalFileName,
            uploadedBy: up.uploadedBy, uploadedDate: up.uploadedDate,
            sampleRate: up.sampleRate, bitDepth: up.bitDepth,
            channels: up.channels || 'Stereo',
            peakLevel: '', description: '',
            ...carriedMusicalMetadata(addToSongClip.metadata),
          },
        }),
      });
      if (!clipRes.ok) throw new Error('Failed to create clip record');

      // Carry the source's notes onto the copy — exactly once (copy-from is not
      // idempotent), and a failure doesn't undo the file copy that already succeeded.
      const notesCopied = await copyNotesToClip(newClipId, { kind: addToSongSourceIsLoose ? 'loose' : 'clip', id: sourceClipId });

      // Track which songs this idea file has been added to, then update local state immediately.
      // Skipped entirely for a loose-file source: it has no real `clips` row for this PATCH
      // to target (would 404), and the loose-file preview doesn't render an addedToSongs
      // pill anyway, so there's nothing for the local-state update below to reflect.
      if (!addToSongSourceIsLoose) {
        const currentAddedTo = addToSongClip.addedToSongs ?? [];
        const newAddedToSongs = [
          ...currentAddedTo,
          { songId: destSongId, songName: destSong.name, instrument: destTrack.name, section: destIdea.sectionName },
        ];
        const patchRes = await fetch(`/api/clips/${sourceClipId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ addedToSongs: newAddedToSongs }),
        });
        const patchBody = await patchRes.json().catch(() => null);
        console.log('[AddToSong PATCH]', { ok: patchRes.ok, status: patchRes.status, body: patchBody });
        if (patchRes.ok) {
          // Update selectedInstrument immediately so pills appear without waiting for refetch
          setSelectedInstrument(prev => {
            if (!prev) return prev;
            return {
              ...prev,
              ideas: prev.ideas.map(idea => ({
                ...idea,
                clips: idea.clips.map(c =>
                  c.id === sourceClipId ? { ...c, addedToSongs: newAddedToSongs } : c
                ),
              })),
            };
          });
        }
      }

      // Background refetch to keep cache consistent
      queryClient.invalidateQueries({ queryKey: bucketKeys.bucket(sourceFileId) });
      queryClient.invalidateQueries({ queryKey: bucketKeys.bucket(destSongId) });
      queryClient.invalidateQueries({ queryKey: ['clip-comment-summary', destSongId] });
      queryClient.invalidateQueries({ queryKey: ['songs'] });
      queryClient.invalidateQueries({ queryKey: ['activity'] });

      const instrName = destTrack.name;
      const sectName = destIdea.sectionName;
      const songName = destSong.name;
      const navSongId = destSongId;

      closeAddToSongModal();

      toast({
        title: `Added to ${songName} — ${instrName} · ${sectName}`,
        description: notesCopied ? undefined : NOTES_NOT_COPIED,
        action: (
          <ToastAction
            altText="Open Workspace"
            className="bg-primary text-black border-primary hover:bg-primary/90 font-bold text-xs"
            onClick={() => setLocation(`/songs/${navSongId}/workspace?instrument=${encodeURIComponent(instrName)}&section=${encodeURIComponent(sectName)}&file=${encodeURIComponent(newClipId)}`)}
          >
            Open Workspace →
          </ToastAction>
        ),
      });
    } catch (err) {
      toast({ variant: 'destructive', title: 'Failed to add to song', description: (err as Error).message });
    } finally {
      setIsAddingToSong(false);
    }
  };

  // Album mutations
  const createAlbumMutation = useMutation({
    mutationFn: async (name: string) => {
      const res = await fetch('/api/albums', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      if (!res.ok) throw new Error('Failed to create album');
      return res.json() as Promise<AlbumWithCount>;
    },
    onSuccess: (album) => {
      queryClient.invalidateQueries({ queryKey: ['albums'] });
      setIsAddAlbumOpen(false);
      setNewAlbumName('');
      setAddAlbumError(null);
      setSelectedAlbum({ ...album, songCount: 0 });
      const s = `tab=files&filter=albums&albumId=${album.id}`;
      appliedAlbumSearchRef.current = s;
      setLocation(`/?${s}`);
    },
    onError: (err) => setAddAlbumError((err as Error).message),
  });

  const renameAlbumMutation = useMutation({
    mutationFn: async ({ id, name }: { id: string; name: string }) => {
      const res = await fetch(`/api/albums/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      if (!res.ok) throw new Error('Failed to rename album');
      return res.json();
    },
    onSuccess: (updated) => {
      queryClient.invalidateQueries({ queryKey: ['albums'] });
      setSelectedAlbum(prev => prev?.id === updated.id ? { ...prev, ...updated } : prev);
      setIsRenameAlbumOpen(false);
      setRenameAlbumName('');
      setRenameAlbumError(null);
    },
    onError: (err) => setRenameAlbumError((err as Error).message),
  });

  const deleteAlbumMutation = useMutation({
    mutationFn: async (id: string) => {
      await fetch(`/api/albums/${id}`, { method: 'DELETE' });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['albums'] });
      queryClient.invalidateQueries({ queryKey: ['album-memberships'] });
      setDeleteAlbumId(null);
      setSelectedAlbum(null);
    },
  });

  const addSongToAlbumMutation = useMutation({
    mutationFn: async ({ albumId, songId }: { albumId: string; songId: string }) => {
      const res = await fetch(`/api/albums/${albumId}/songs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ songId }),
      });
      if (!res.ok) throw new Error('Failed to add to album');
      return res.json() as Promise<{ added: boolean }>;
    },
    onSuccess: (result, { albumId }) => {
      queryClient.invalidateQueries({ queryKey: ['albums'] });
      queryClient.invalidateQueries({ queryKey: ['album-songs', albumId] });
      queryClient.invalidateQueries({ queryKey: ['album-memberships'] });
      queryClient.invalidateQueries({ queryKey: ['activity'] });
      return result;
    },
  });

  const removeSongFromAlbumMutation = useMutation({
    mutationFn: async ({ albumId, songId }: { albumId: string; songId: string }) => {
      await fetch(`/api/albums/${albumId}/songs/${songId}`, { method: 'DELETE' });
    },
    onSuccess: (_data, { albumId }) => {
      queryClient.invalidateQueries({ queryKey: ['albums'] });
      queryClient.invalidateQueries({ queryKey: ['album-songs', albumId] });
      queryClient.invalidateQueries({ queryKey: ['album-memberships'] });
      queryClient.invalidateQueries({ queryKey: ['activity'] });
    },
  });

  const moveAlbumSongMutation = useMutation({
    mutationFn: async ({ albumId, songId, direction }: { albumId: string; songId: string; direction: 'up' | 'down' }) => {
      await fetch(`/api/albums/${albumId}/songs/${songId}/move`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ direction }),
      });
    },
    onSuccess: (_data, { albumId }) => {
      queryClient.invalidateQueries({ queryKey: ['album-songs', albumId] });
    },
  });

  // songId → album names[] map for the membership indicator
  const membershipMap = memberships.reduce<Record<string, string[]>>((acc, m) => {
    if (!acc[m.songId]) acc[m.songId] = [];
    acc[m.songId].push(m.albumName);
    return acc;
  }, {});

  const handleCreateAlbum = () => {
    const name = newAlbumName.trim();
    if (!name) return;
    const dup = albumList.some(a => a.name.toLowerCase() === name.toLowerCase());
    if (dup) { setAddAlbumError('An album with that name already exists.'); return; }
    createAlbumMutation.mutate(name);
  };

  const handleRenameAlbum = () => {
    const name = renameAlbumName.trim();
    if (!name || !selectedAlbum) return;
    const dup = albumList.some(a => a.id !== selectedAlbum.id && a.name.toLowerCase() === name.toLowerCase());
    if (dup) { setRenameAlbumError('An album with that name already exists.'); return; }
    renameAlbumMutation.mutate({ id: selectedAlbum.id, name });
  };

  const openAlbumSongPicker = () => {
    setAlbumSongPickerSearch('');
    setAlbumSongPickerSelected(new Set());
    setIsAlbumSongPickerOpen(true);
  };

  const handleAddSongsToAlbum = async () => {
    if (!selectedAlbum || albumSongPickerSelected.size === 0) return;
    setAlbumSongPickerAdding(true);
    const pickerSongs = songs.filter(s => s.type === 'song' || !s.type);
    const toAdd = pickerSongs.filter(s => albumSongPickerSelected.has(s.id));
    for (const song of toAdd) {
      await fetch(`/api/albums/${selectedAlbum.id}/songs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ songId: song.id }),
      });
    }
    queryClient.invalidateQueries({ queryKey: ['albums'] });
    queryClient.invalidateQueries({ queryKey: ['album-songs', selectedAlbum.id] });
    queryClient.invalidateQueries({ queryKey: ['album-memberships'] });
    const count = albumSongPickerSelected.size;
    const albumName = selectedAlbum.name;
    setAlbumSongPickerAdding(false);
    setIsAlbumSongPickerOpen(false);
    toast({
      className: 'border-primary/50 bg-[#161410] shadow-[0_0_24px_rgba(234,179,8,0.25)]',
      title: `Added to ${albumName}`,
      description: count === 1
        ? <span className="text-white font-semibold">{toAdd[0].name}</span>
        : <span><span className="text-white font-semibold">{count}</span><span className="text-white/70"> songs added</span></span>,
    });
  };

  const openProjectModal = () => {
    setNewName('');
    setNewBpm(String(settings?.defaultBpm ?? 120));
    setNewSections(settings?.defaultSections ?? DEFAULT_SECTIONS);
    setNewInstruments(settings?.defaultInstruments ?? DEFAULT_INSTRUMENTS);
    setIsNewProjectOpen(true);
  };

  const closeModal = () => {
    setIsNewProjectOpen(false);
    setNewName('');
  };


  const handleCreate = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;
    createSong.mutate({
      name: newName.trim(),
      bpm: clampSongBpm(newBpm),
      sections: newSections.length > 0 ? newSections : (settings?.defaultSections ?? DEFAULT_SECTIONS),
      instruments: newInstruments.length > 0 ? newInstruments : (settings?.defaultInstruments ?? DEFAULT_INSTRUMENTS),
    });
  };

  return (
    <LooseFileInfoProvider value={looseFileInfo.open}>
    <div className="min-h-screen bg-[#09090b] text-white font-sans selection:bg-primary/30">
      <AppHeader
        activeNav={activeTab === 'files' ? 'library' : 'home'}
      />

      <main className="max-w-5xl mx-auto px-6 py-12">

        {activeTab === 'dashboard' && (
        <>
        {/* Personalized greeting */}
        <div className="mb-4 flex items-center justify-between gap-4">
          <div>
            <h1 className="text-2xl font-heading font-black tracking-tight text-white">
              {greetingMain}
            </h1>
            <p className={cn('text-sm mt-1', statusSublineNode ? 'text-white/70' : 'text-muted-foreground')}>
              {statusSublineNode ?? greetingFlavor}
            </p>
          </div>
          <Button
            onClick={() => { setCreateSongSource('header'); setIsChoiceOpen(true); }}
            className="h-9 px-4 bg-primary text-black hover:bg-primary/90 font-bold text-xs flex items-center gap-2 shrink-0"
          >
            <Plus size={14} /> Create New
          </Button>
        </div>

        {isNewBand ? (
          /* Onboarding — no songs, no activity yet */
          <div className="flex justify-center mt-16">
            <div className="text-center max-w-sm">
              <div className="w-16 h-16 rounded-2xl bg-gradient-to-br from-primary/20 to-primary/5 border border-primary/20 flex items-center justify-center mb-6 mx-auto">
                <Music2 size={28} className="text-primary/60" />
              </div>
              <h2 className="text-xl font-heading font-black tracking-tight text-white mb-2">
                Create something new
              </h2>
              <p className="text-sm text-muted-foreground mb-8">
                Songs, ideas, and everything your band makes lives here.
              </p>
              <Button
                onClick={() => { setCreateSongSource('header'); setIsChoiceOpen(true); }}
                className="h-10 px-6 bg-primary text-black hover:bg-primary/90 font-bold text-xs flex items-center gap-2 mx-auto"
              >
                <Plus size={14} /> Create New
              </Button>
            </div>
          </div>
        ) : (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-8 items-start">

          {/* Left column — Songs + Tasks */}
          <div ref={leftColRef} className="lg:col-span-2 space-y-12">

            {/* Song list */}
            <div>
              <h2 className="text-xs font-bold uppercase tracking-widest text-white/80 mb-1">Your Songs</h2>
              {realSongs.length > 0 && <p className="text-sm text-muted-foreground mb-4">Select a project to open its workspace.</p>}
              {isLoading && (
                <div className="text-sm text-muted-foreground">Loading…</div>
              )}

              {!isLoading && realSongs.length === 0 && (
                <div className="flex flex-col items-center justify-center py-16 text-center">
                  <p className="text-sm text-white/40 mb-4">No songs yet.</p>
                  <Button
                    onClick={() => { setCreateSongSource('header'); setIsChoiceOpen(true); }}
                    className="h-10 px-6 bg-primary text-black hover:bg-primary/90 font-bold text-xs flex items-center gap-2"
                  >
                    <Plus size={14} /> Create New
                  </Button>
                </div>
              )}

              {!isLoading && realSongs.length > 0 && (() => {
                const recentSongs = realSongs.slice(0, 3);
                const renderCard = (song: Song) => (
                  <div
                    key={song.id}
                    onClick={() => setLocation(`/songs/${song.id}`)}
                    className="bg-gradient-to-r from-[#181C26] to-[#181C26]/80 rounded-2xl p-6 border border-white/5 hover:border-primary/30 hover:shadow-[0_0_30px_rgba(212,175,55,0.08)] transition-all cursor-pointer group relative overflow-hidden"
                  >
                    <div className="absolute right-0 top-0 bottom-0 w-48 bg-gradient-to-l from-primary/5 to-transparent pointer-events-none" />
                    <div className="flex items-center justify-between relative z-10">
                      <div className="flex items-center gap-4 min-w-0">
                        <div className="w-10 h-10 rounded-lg bg-gradient-to-br from-primary/20 to-primary/5 border border-primary/20 flex items-center justify-center shrink-0 group-hover:border-primary/40 transition-colors">
                          <Music2 size={18} className="text-primary/70" />
                        </div>
                        <div className="min-w-0">
                          <h3 className="text-xl font-heading font-black tracking-tight text-white group-hover:text-primary transition-colors truncate mb-1">
                            {song.name}
                          </h3>
                          <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                            <Clock size={10} className="text-primary/40 shrink-0" />
                            Updated {formatDate(song.updatedAt)}
                          </div>
                        </div>
                      </div>
                      <div className="flex items-center gap-3 shrink-0 ml-4">
                        {(() => {
                          const counts = taskCountsBySong[song.id];
                          if (!counts) return null;
                          const allDone = counts.completed === counts.total;
                          return (
                            <div className={cn(
                              'text-[10px] font-bold uppercase tracking-widest px-2 py-1 rounded border',
                              allDone
                                ? 'bg-primary/10 text-primary border-primary/20'
                                : 'bg-black/40 text-muted-foreground border-white/5'
                            )}>
                              {counts.completed}/{counts.total} tasks
                            </div>
                          );
                        })()}
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <button
                              onClick={e => e.stopPropagation()}
                              className="w-7 h-7 rounded flex items-center justify-center text-white/0 group-hover:text-white/40 hover:!text-white hover:bg-white/8 transition-colors"
                            >
                              <MoreHorizontal size={15} />
                            </button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent
                            align="end"
                            className="bg-[#0c0c0e] border-white/10 min-w-[130px]"
                            onClick={e => e.stopPropagation()}
                          >
                            <DropdownMenuItem
                              className="text-red-400 focus:text-red-400 focus:bg-red-500/10 cursor-pointer text-xs flex items-center gap-2"
                              onClick={e => { e.stopPropagation(); setSongToDelete(song); }}
                            >
                              <Trash2 size={13} /> Delete
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                        <div className="w-9 h-9 rounded-full bg-primary/10 flex items-center justify-center group-hover:scale-110 group-hover:bg-primary transition-all">
                          <ChevronRight size={20} className="text-primary group-hover:text-black" />
                        </div>
                      </div>
                    </div>
                  </div>
                );
                const filteredSongs = realSongs.filter(s =>
                  s.name.toLowerCase().includes(songSearch.toLowerCase())
                );
                return (
                  <div className="flex flex-col gap-3">
                    {recentSongs.map(renderCard)}
                    {realSongs.length > 3 && (
                      <Popover onOpenChange={open => { if (!open) setSongSearch(''); }}>
                        <PopoverTrigger asChild>
                          <button className="self-start text-xs text-white/30 hover:text-white/55 transition-colors py-1">
                            Show all songs ↓
                          </button>
                        </PopoverTrigger>
                        <PopoverContent
                          align="start"
                          sideOffset={8}
                          className="w-80 p-0 bg-[#0c0c0e] border-white/10"
                        >
                          <div className="flex items-center gap-2 px-3 py-2.5 border-b border-white/8">
                            <Search size={13} className="text-white/30 shrink-0" />
                            <input
                              autoFocus
                              value={songSearch}
                              onChange={e => setSongSearch(e.target.value)}
                              placeholder="Search songs…"
                              className="flex-1 bg-transparent text-sm text-white placeholder:text-white/25 outline-none"
                            />
                          </div>
                          <div className="max-h-64 overflow-y-auto divide-y divide-white/5 [&::-webkit-scrollbar]:w-1 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-white/10 [&::-webkit-scrollbar-track]:bg-transparent">
                            {filteredSongs.length === 0 ? (
                              <p className="px-4 py-5 text-xs text-white/30 text-center">No songs match.</p>
                            ) : filteredSongs.map(song => {
                              const counts = taskCountsBySong[song.id];
                              const allDone = counts && counts.completed === counts.total;
                              return (
                                <button
                                  key={song.id}
                                  onClick={() => setLocation(`/songs/${song.id}`)}
                                  className="w-full text-left flex items-center justify-between px-4 py-2.5 hover:bg-white/[0.03] transition-colors group"
                                >
                                  <span className="text-sm text-white/70 group-hover:text-white transition-colors truncate">{song.name}</span>
                                  <div className="flex items-center gap-2.5 shrink-0 ml-3">
                                    {counts && (
                                      <span className={cn(
                                        'text-[10px] font-bold uppercase tracking-widest px-1.5 py-0.5 rounded border',
                                        allDone
                                          ? 'bg-primary/10 text-primary border-primary/20'
                                          : 'bg-black/40 text-white/30 border-white/5'
                                      )}>
                                        {counts.completed}/{counts.total}
                                      </span>
                                    )}
                                    <ChevronRight size={13} className="text-white/20 group-hover:text-white/50 transition-colors" />
                                  </div>
                                </button>
                              );
                            })}
                          </div>
                        </PopoverContent>
                      </Popover>
                    )}
                  </div>
                );
              })()}
            </div>

            {/* Upcoming Tasks */}
            <section>
              <div className="flex items-center justify-between mb-4">
                <h2 className="text-xs font-bold uppercase tracking-widest text-white/80">Upcoming Tasks</h2>
              </div>
              {activeTasks.length === 0 ? (
                <div className="bg-[#181C26]/60 rounded-xl border border-white/5 px-5 py-8 text-center">
                  <p className="text-xs text-muted-foreground">Tasks assigned to you appear here.</p>
                </div>
              ) : (
                <>
                <div className="bg-[#181C26] rounded-xl border border-white/5 overflow-hidden divide-y divide-white/5">
                  {visibleTasks.map(task => (
                    <div
                      key={task.id}
                      onClick={() => setLocation(`/songs/${task.songId}/workspace?instrument=${encodeURIComponent(task.instrument)}&section=${encodeURIComponent(task.sectionName)}`)}
                      className="flex items-center justify-between px-5 py-3.5 hover:bg-white/[0.02] transition-colors cursor-pointer group"
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <Circle
                          size={14}
                          className={cn(
                            'shrink-0',
                            task.status === 'in-progress' ? 'text-primary fill-primary/20' : 'text-white/20'
                          )}
                        />
                        <div className="min-w-0">
                          <p className="text-sm font-semibold text-white/90 group-hover:text-primary transition-colors truncate">
                            {task.instrument}
                            <span className="mx-1.5 text-white/20 font-normal">·</span>
                            <span className="text-white/50 font-normal">{task.sectionName}</span>
                          </p>
                          <p className="text-[11px] text-muted-foreground truncate">{task.songName}</p>
                        </div>
                      </div>
                      <div className="flex items-center gap-3 shrink-0 ml-4">
                        {task.dueDate && (
                          <span className={cn(
                            'flex items-center gap-1 text-[10px] font-medium',
                            parseLocalDate(task.dueDate) < new Date() ? 'text-red-400' : 'text-muted-foreground'
                          )}>
                            <Clock size={10} className={parseLocalDate(task.dueDate) < new Date() ? 'text-red-400' : 'text-primary/40'} />
                            {formatDueDate(task.dueDate)}
                          </span>
                        )}
                        <span className={cn(
                          'text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded border',
                          task.status === 'in-progress'
                            ? 'bg-primary/10 text-primary border-primary/20'
                            : 'bg-white/5 text-white/50 border-white/10'
                        )}>
                          {STATUS_LABEL[task.status] ?? task.status}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
                {activeTasks.length > 5 && (
                  <button
                    onClick={() => setShowAllTasks(v => !v)}
                    className="mt-2 w-full text-center text-xs font-bold text-white/40 hover:text-primary transition-colors py-2"
                  >
                    {showAllTasks ? 'Show less' : `Show all ${activeTasks.length} tasks`}
                  </button>
                )}
                </>
              )}
            </section>

          </div>

          {/* Right column — Activity sidebar */}
          <div className="lg:col-span-1">
            <h2 className="text-xs font-bold uppercase tracking-widest text-white/80 mb-4">Activity</h2>
            {activityEvents.length === 0 ? (
              <div className="bg-[#181C26]/60 rounded-xl border border-white/5 px-5 py-8 text-center">
                <p className="text-xs text-muted-foreground leading-relaxed">
                  Activity from {user?.bandName ?? 'your band'} shows up here — uploads, comments, and task updates.
                </p>
              </div>
            ) : (
              <div
                className="bg-[#181C26] rounded-xl border border-white/5 divide-y divide-white/5 overflow-y-auto [&::-webkit-scrollbar]:w-1 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-white/10 [&::-webkit-scrollbar-track]:bg-transparent"
                style={{ height: activityHeight ?? 500, scrollbarWidth: 'thin', scrollbarColor: 'rgba(255,255,255,0.1) transparent' }}
              >
                {activityEvents.map((event: ActivityEvent, i: number) => (
                  <div
                    key={i}
                    onClick={event.songDeleted ? undefined : () => {
                      const url = activityUrl(event);
                      console.log('[Activity click]', {
                        type: event.type,
                        source: event.source,
                        clipId: event.clipId,
                        taskId: event.taskId,
                        songId: event.songId,
                        instrument: event.instrument,
                        sectionName: event.sectionName,
                        reviewId: event.reviewId,
                        commentId: event.commentId,
                        url,
                      });
                      setLocation(url);
                    }}
                    className={cn(
                      'flex items-start justify-between px-4 py-3 transition-colors group gap-3',
                      !event.songDeleted && 'hover:bg-white/[0.02] cursor-pointer',
                    )}
                  >
                    <div className="min-w-0">
                      <p className={cn('text-sm text-white/80 transition-colors leading-snug', !event.songDeleted && 'group-hover:text-white')}>
                        {capitalize(event.description)}
                      </p>
                      <p className="text-[11px] text-muted-foreground mt-0.5 truncate">{event.songName}</p>
                    </div>
                    <span className="text-[10px] text-muted-foreground shrink-0 mt-0.5">{timeAgo(event.timestamp)}</span>
                  </div>
                ))}
              </div>
            )}
          </div>

        </div>
        )} {/* end isNewBand ternary */}
        </>
        )}

        {/* ── Files tab ──────────────────────────────────────────────────────── */}
        {activeTab === 'files' && (
          <div>
            {/* Library header */}
            <div className="mb-4 flex items-center justify-between gap-4">
              <div>
                <h1 className="text-2xl font-heading font-black tracking-tight text-white">Library</h1>
                <p className="text-sm mt-1 text-white/70">
                  {(() => {
                    const sc = songs.filter(s => s.type === 'song' || !s.type).length;
                    const ic = songs.filter(s => s.type === 'idea').length;
                    const ac = albumList.length;
                    return `${sc} ${sc === 1 ? 'Song' : 'Songs'} · ${ic} ${ic === 1 ? 'Idea' : 'Ideas'} · ${ac} ${ac === 1 ? 'Album' : 'Albums'}`;
                  })()}
                </p>
              </div>
              <Button
                onClick={() => { setCreateSongSource('header'); setIsChoiceOpen(true); }}
                className="h-9 px-4 bg-primary text-black hover:bg-primary/90 font-bold text-xs flex items-center gap-2 shrink-0"
              >
                <Plus size={14} /> Create New
              </Button>
            </div>
            {/* Controls row — filter buttons + sort dropdown */}
            <div className="flex items-center justify-between mb-3">
              <div className="flex items-center gap-1 bg-white/[0.04] rounded-lg p-1 border border-white/5">
                {(['songs', 'ideas', 'albums'] as const).map(f => (
                  <button
                    key={f}
                    onClick={() => { setLocation(`/?tab=files&filter=${f}`); setSelectedFile(null); setSelectedInstrument(null); setSelectedSection(null); setSelectedAlbum(null); }}
                    className={cn(
                      'px-3 py-1.5 rounded-md text-xs font-bold transition-all',
                      filesFilter === f ? 'bg-white/10 text-white' : 'text-white/40 hover:text-white/70'
                    )}
                  >
                    {f === 'songs' ? 'Songs' : f === 'ideas' ? 'Ideas' : 'Albums'}
                  </button>
                ))}
              </div>
              {filesFilter !== 'albums' && (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <button className="flex items-center gap-1.5 text-xs text-white/50 hover:text-white transition-colors px-3 py-1.5 rounded-md border border-white/8 bg-white/[0.02] hover:bg-white/[0.04]">
                      <ArrowUpDown size={11} />
                      {filesSort === 'recent' ? 'Recent' : filesSort === 'name-asc' ? 'Name A–Z' : 'Name Z–A'}
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="bg-[#0c0c0e] border-white/10 min-w-[130px]">
                    {(['recent', 'name-asc', 'name-desc'] as const).map(s => (
                      <DropdownMenuItem
                        key={s}
                        onClick={() => setFilesSort(s)}
                        className="text-xs flex items-center justify-between cursor-pointer"
                      >
                        {s === 'recent' ? 'Recent' : s === 'name-asc' ? 'Name A–Z' : 'Name Z–A'}
                        {filesSort === s && <Check size={12} className="text-primary ml-3" />}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            </div>

            {/* Browser — conditional by mode */}
            {filesFilter === 'songs' ? (
            <DndContext
              sensors={looseFileOrganizeDnd.sensors}
              collisionDetection={looseFileOrganizeDnd.collisionDetection}
              onDragStart={looseFileOrganizeDnd.handleDragStart}
              onDragEnd={handleSongsDragEnd}
              onDragCancel={looseFileOrganizeDnd.handleDragCancel}
              autoScroll={columnSafeAutoScroll}
            >
            <SongsSpringLoadedRows options={songsSpringOptions} />
            <SongsDragSurface className="bg-[#181C26] rounded-xl border border-white/5 overflow-hidden flex h-[560px] relative">

              {/* Column 1 — Songs */}
              <div className="w-52 shrink-0 border-r border-white/5 flex flex-col">
                <div className="px-3 py-2 text-[10px] uppercase tracking-tighter text-muted-foreground font-bold border-b border-white/5 bg-white/[0.02] flex items-center justify-between group/songsheader">
                  <span>Songs</span>
                  <button
                    onClick={() => { setCreateSongSource('browser'); openProjectModal(); }}
                    className="opacity-0 group-hover/songsheader:opacity-100 hover:text-primary transition-all p-0.5"
                  >
                    <Plus size={12} />
                  </button>
                </div>
                <div {...columnScrollAttrs} className="flex-1 overflow-y-auto p-2 space-y-1 [&::-webkit-scrollbar]:w-1 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-white/10 [&::-webkit-scrollbar-track]:bg-transparent">
                  {filteredFiles.length === 0 ? (
                    <p className="text-[10px] text-muted-foreground/40 italic text-center mt-8 px-2 uppercase tracking-widest leading-relaxed">No songs yet — create one</p>
                  ) : filteredFiles.map(item => {
                    const isIdea = item.type === 'idea';
                    const albumNames = membershipMap[item.id] ?? [];
                    return (
                      <ContextMenu key={item.id}>
                        <ContextMenuTrigger asChild>
                          <button
                            onClick={() => {
                              setSelectedFile(item); setSelectedInstrument(null); setSelectedSection(null);
                              const s = `tab=files&filter=songs&songId=${item.id}`;
                              appliedSearchRef.current = s; setLocation(`/?${s}`);
                            }}
                            className={cn(
                              'w-full flex items-center justify-between p-2 rounded text-xs transition-all',
                              selectedFile?.id === item.id
                                ? 'bg-primary/20 text-primary shadow-[inset_0_0_10px_rgba(212,175,55,0.05)]'
                                : cn('text-muted-foreground', DRAG_SURFACE_ROW_HOVER)
                            )}
                          >
                            <div className="flex items-center gap-2 min-w-0">
                              {isIdea
                                ? <Lightbulb size={13} className="shrink-0" />
                                : <Music2 size={13} className="shrink-0" fill={item.hasFiles ? 'currentColor' : 'none'} />}
                              <span className="font-bold tracking-tight truncate">{item.name}</span>
                              {albumNames.length > 0 && (
                                <TooltipProvider delayDuration={300}>
                                  <Tooltip>
                                    <TooltipTrigger asChild>
                                      <span><Disc size={11} className="shrink-0 text-white/30" /></span>
                                    </TooltipTrigger>
                                    <TooltipContent className="bg-[#0c0c0e] border-white/10 text-xs p-2 space-y-0.5 text-white/80">
                                      {albumNames.map(n => <div key={n}>{n}</div>)}
                                    </TooltipContent>
                                  </Tooltip>
                                </TooltipProvider>
                              )}
                            </div>
                            <ChevronRight size={12} className="opacity-40 shrink-0 ml-1" />
                          </button>
                        </ContextMenuTrigger>
                        <ContextMenuContent className="bg-[#0c0c0e] border-white/10 min-w-[160px] shadow-xl">
                          {albumList.length === 0 ? (
                            <ContextMenuItem disabled className="text-xs text-white/30 italic">No albums yet</ContextMenuItem>
                          ) : (
                            <ContextMenuSub>
                              <ContextMenuSubTrigger className="text-xs cursor-pointer flex items-center gap-2">
                                <Disc size={13} /> Add to Album
                              </ContextMenuSubTrigger>
                              <ContextMenuSubContent className="bg-[#0c0c0e] border-white/10 min-w-[140px]">
                                {albumList.map(album => (
                                  <ContextMenuItem
                                    key={album.id}
                                    className="text-xs cursor-pointer"
                                    onClick={() => {
                                      addSongToAlbumMutation.mutate(
                                        { albumId: album.id, songId: item.id },
                                        {
                                          onSuccess: (result) => {
                                            if (!result.added) {
                                              toast({ description: `Already in ${album.name}` });
                                            } else {
                                              toast({
                                                className: 'border-primary/50 bg-[#161410] shadow-[0_0_24px_rgba(234,179,8,0.25)]',
                                                title: 'Added to album',
                                                description: (
                                                  <span>
                                                    <span className="text-white font-semibold">{item.name}</span>
                                                    <span className="text-white/40"> → </span>
                                                    <span className="text-white font-semibold">{album.name}</span>
                                                  </span>
                                                ),
                                              });
                                            }
                                          },
                                        }
                                      );
                                    }}
                                  >
                                    {album.name}
                                  </ContextMenuItem>
                                ))}
                              </ContextMenuSubContent>
                            </ContextMenuSub>
                          )}
                          <ContextMenuSeparator className="bg-white/5" />
                          <ContextMenuItem
                            onClick={() => openLibraryDelete(item)}
                            className="text-xs text-red-400 focus:text-red-400 focus:bg-red-500/10 cursor-pointer flex items-center gap-2"
                          >
                            <Trash2 size={13} /> Delete Song
                          </ContextMenuItem>
                        </ContextMenuContent>
                      </ContextMenu>
                    );
                  })}
                </div>
              </div>

              {/* Column 2 — Instruments / Folders */}
              <SongsTracksColumnDropZone
                songId={selectedFile?.id ?? null}
                className={cn(
                  'w-44 shrink-0 border-r border-white/5 flex flex-col transition-colors',
                  songsTracksColumnDrop.isOver && selectedFile ? NATIVE_DROP_COLUMN_CLASS : 'bg-black/10'
                )}
                nativeDropHandlers={songsTracksColumnDrop.handlers}
              >
                <div className="px-3 py-2 text-[10px] uppercase tracking-tighter text-muted-foreground font-bold border-b border-white/5 bg-white/[0.02] flex items-center justify-between group/instrheader">
                  <span>{selectedFile?.type === 'idea' ? 'Folders' : 'Tracks'}</span>
                  {selectedFile && selectedFile.type !== 'idea' && (
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <button className="opacity-0 group-hover/instrheader:opacity-100 hover:text-primary transition-all p-0.5">
                          <Plus size={12} />
                        </button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end" className="bg-popover border-border min-w-[160px]">
                        <DropdownMenuItem
                          className="text-xs cursor-pointer"
                          onClick={() => { setNewInstrumentName(''); setIsAddInstrumentOpen(true); }}
                        >
                          Add Track
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          className="text-xs cursor-pointer"
                          onClick={() => { setUploadMode('loose'); setIsUploadOpen(true); }}
                        >
                          Add Files
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  )}
                </div>
                <div {...columnScrollAttrs} className="flex-1 overflow-y-auto p-2 space-y-1 [&::-webkit-scrollbar]:w-1 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-white/10 [&::-webkit-scrollbar-track]:bg-transparent">
                  {!selectedFile ? (
                    <p className="text-[10px] text-muted-foreground/40 italic text-center mt-10 px-3 uppercase tracking-widest leading-relaxed">Select a project</p>
                  ) : (
                    <>
                      {fileBucket.length === 0 && selectedFileLooseFiles.length === 0 && (
                        <p className="text-[10px] text-muted-foreground/40 italic text-center mt-10 px-3 uppercase tracking-widest leading-relaxed">
                          No {selectedFile.type === 'idea' ? 'folders' : 'tracks'}
                        </p>
                      )}
                      {fileBucket.map(track => (
                        <SongsTrackRow
                          key={track.id}
                          track={track}
                          isSelected={selectedInstrument?.id === track.id}
                          onSelect={() => selectSongsTrack(track)}
                          onFileDrop={(files) => handleSongsTrackFileDrop(files, track)}
                          nativeHold={songsNativeHolds.trackHold(track.id)}
                          onRemove={selectedFile.type === 'song'
                            ? () => { setRemoveTrackTarget(track); setIsRemoveTrackOpen(true); }
                            : undefined}
                        />
                      ))}
                      {selectedFileLooseFiles.map(lf => (
                        <LooseFileRow key={lf.id} looseFile={lf} songId={selectedFile.id} />
                      ))}
                    </>
                  )}
                </div>
              </SongsTracksColumnDropZone>

              {/* Column 3 — Sections / Subfolders */}
              <SongsSectionsColumnDropZone
                selectedTrackId={selectedInstrument?.id ?? null}
                selectedTrackName={selectedInstrument?.name ?? null}
                songId={selectedFile?.id ?? null}
                flashNonce={songsSectionsFlashNonce}
                className={cn(
                  'w-44 shrink-0 border-r border-white/5 flex flex-col bg-black/[0.15] transition-colors',
                  songsSectionsColumnDrop.isOver && NATIVE_DROP_COLUMN_CLASS
                )}
                nativeDropHandlers={songsSectionsColumnDrop.handlers}
              >
                <div className="px-3 py-2 text-[10px] uppercase tracking-tighter text-muted-foreground font-bold border-b border-white/5 bg-white/[0.02] flex items-center justify-between group/sectheader">
                  <span>{selectedFile?.type === 'idea' ? 'Subfolders' : 'Sections'}</span>
                  {selectedInstrument && selectedFile?.type !== 'idea' && (
                    <button
                      onClick={() => { setNewSectionName(''); setIsAddSectionOpen(true); }}
                      className="opacity-0 group-hover/sectheader:opacity-100 hover:text-primary transition-all p-0.5"
                    >
                      <Plus size={12} />
                    </button>
                  )}
                </div>
                <div {...columnScrollAttrs} className="flex-1 overflow-y-auto p-2 space-y-1 [&::-webkit-scrollbar]:w-1 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-white/10 [&::-webkit-scrollbar-track]:bg-transparent">
                  {!selectedInstrument ? (
                    <p className="text-[10px] text-muted-foreground/40 italic text-center mt-10 px-3 uppercase tracking-widest leading-relaxed">
                      Select {selectedFile?.type === 'idea' ? 'a folder' : 'a track'}
                    </p>
                  ) : (
                    <>
                      {selectedInstrument.ideas.length === 0 && selectedTrackLooseFiles.length === 0 && (
                        <p className="text-[10px] text-muted-foreground/40 italic text-center mt-10 px-3 uppercase tracking-widest leading-relaxed">No sections</p>
                      )}
                      {selectedInstrument.ideas.map(idea => (
                        <SongsSectionRow
                          key={idea.id}
                          idea={idea}
                          isSelected={selectedSection?.id === idea.id}
                          onSelect={() => selectSongsSection(idea)}
                          onFileDrop={(files) => handleSongsSectionFileDrop(files, idea)}
                          songId={selectedFile!.id}
                          trackName={selectedInstrument!.name}
                          nativeHold={songsNativeHolds.sectionHold(idea.id)}
                          onRemove={selectedFile?.type === 'song'
                            ? () => { setRemoveSectionTarget({ idea, trackName: selectedInstrument!.name }); setIsRemoveSectionOpen(true); }
                            : undefined}
                        />
                      ))}
                      {/* Track-scoped resting tier — always below the Section list,
                          same as MediaBucket's Sections column. */}
                      {selectedFile && selectedTrackLooseFiles.map(lf => (
                        <LooseFileRow key={lf.id} looseFile={lf} songId={selectedFile.id} />
                      ))}
                    </>
                  )}
                </div>
              </SongsSectionsColumnDropZone>

              {/* Column 4 — Files */}
              <SongsFilesColumnDropZone
                selectedSection={selectedSection}
                songId={selectedFile?.id ?? null}
                trackName={selectedInstrument?.name ?? null}
                flashNonce={songsFilesFlashNonce}
                className={cn(
                  'flex-1 flex flex-col transition-colors',
                  songsFilesColumnDrop.isOver ? NATIVE_DROP_COLUMN_CLASS : 'bg-black/20'
                )}
                nativeDropHandlers={songsFilesColumnDrop.handlers}
              >
                <div className="px-3 h-8 flex items-center justify-between border-b border-white/5 bg-white/[0.02] shrink-0">
                  <span className="text-[10px] uppercase tracking-tighter text-muted-foreground font-bold">Files</span>
                  {selectedSection && (
                    <div className="flex items-center gap-3">
                      {selectedFile?.type !== 'idea' && selectedInstrument && (
                        <button
                          onClick={() => setLocation(`/songs/${selectedFile!.id}/workspace?instrument=${encodeURIComponent(selectedInstrument.name)}&section=${encodeURIComponent(selectedSection.sectionName)}`)}
                          className="text-[10px] text-primary/70 hover:text-primary transition-colors font-bold"
                        >
                          Open in Workspace ↗
                        </button>
                      )}
                      <button
                        onClick={() => { setUploadMode('placed'); setIsUploadOpen(true); }}
                        className="flex items-center gap-1 text-[10px] bg-primary/10 text-primary border border-primary/20 hover:bg-primary/20 transition-colors rounded px-2 py-1 font-bold"
                      >
                        <Upload size={10} />
                        Upload
                      </button>
                    </div>
                  )}
                </div>
                <div {...columnScrollAttrs} className="flex-1 overflow-y-auto p-3 space-y-2 [&::-webkit-scrollbar]:w-1 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-white/10 [&::-webkit-scrollbar-track]:bg-transparent">
                  {!selectedSection ? (
                    <p className="text-[10px] text-muted-foreground/40 italic text-center mt-10 px-3 uppercase tracking-widest leading-relaxed">
                      {!selectedInstrument
                        ? 'Select a track to browse sections'
                        : `Select a ${selectedFile?.type === 'idea' ? 'subfolder' : 'section'} to view files`}
                    </p>
                  ) : selectedSection.clips.length === 0 ? (
                    <div className={cn(
                      'flex flex-col items-center justify-start pt-4 border-2 border-dashed rounded-lg transition-colors mx-1',
                      songsFilesColumnDrop.isOver ? 'border-primary/50 bg-primary/5' : 'border-white/8'
                    )}>
                      <Upload size={20} className={cn('mb-3', songsFilesColumnDrop.isOver ? 'text-primary/60' : 'text-white/15')} />
                      <p className={cn('text-[10px] uppercase tracking-widest mb-1', songsFilesColumnDrop.isOver ? 'text-primary/70' : 'text-muted-foreground/50')}>
                        No files yet
                      </p>
                      <p className="text-[10px] text-muted-foreground/30">Drop audio files or use Upload above</p>
                    </div>
                  ) : (
                    <>
                      {selectedSection.clips.map(clip => (
                        <SongsClipContextMenuCard
                          key={clip.id}
                          clip={clip}
                          dragData={{
                            clip: apiClipToClip({ ...clip, isFullTake: selectedSection.isFullTake ?? false }),
                            type: BUCKET_CLIP_DRAG_TYPE,
                            trackId: selectedSection.trackId,
                            trackName: selectedInstrument!.name,
                            ideaId: selectedSection.id,
                            songId: selectedFile!.id,
                            // From the idea, never the section name (see BucketClipDragData).
                            isFullTake: selectedSection.isFullTake ?? false,
                          }}
                          onMoreInfo={() => openClipInfo(clip)}
                          onAddNote={() => openClipInfo(clip, { focusNotes: true })}
                          onMarkFinal={() => markFinalMutation.mutate(clip.id)}
                          onMoveOut={selectedFile?.type === 'song' && !selectedSection.isFullTake
                            ? () => versionMoveDnd.moveOutOfSection({
                                clipId: clip.id,
                                clipName: clip.name,
                                songId: selectedFile.id,
                                sourceTrackName: selectedInstrument?.name ?? '',
                                sourceSectionName: selectedSection.sectionName,
                              })
                            : undefined}
                          onRemove={() => removeVersion.run({
                            clipId: clip.id,
                            clipName: clip.name,
                            songId: selectedFile!.id,
                            trackName: selectedInstrument?.name ?? null,
                          })}
                          notesBadge={clipNotesBadge(clip)}
                        />
                      ))}
                    </>
                  )}
                </div>
              </SongsFilesColumnDropZone>

            </SongsDragSurface>
            <LooseFileDragOverlay clip={looseFileOrganizeDnd.activeDrag} />
            <VersionMoveInUseDialog dialogProps={versionMoveDnd.dialogProps} vars={versionMoveDnd.pendingVars} />
            <ClipInUseDialog
              {...removeVersion.dialogProps}
              actionLabel="Remove anyway"
              intro={removeVersion.pendingVars ? `Removing "${removeVersion.pendingVars.clipName}" will:` : undefined}
              describe={(d) => describeLeaveDependents(d, removeVersion.pendingVars?.trackName ?? null)}
            />
            </DndContext>
            ) : filesFilter === 'ideas' ? (
            /* Ideas — 2-column browser. No Folder step: Column 2 is the selected
               Idea's flat file list directly (see ensureIdeaDefaultFolder on the
               server for how a clip is associated with an Idea under the hood). */
            <DndContext
              sensors={looseFileOrganizeDnd.sensors}
              collisionDetection={looseFileOrganizeDnd.collisionDetection}
              onDragStart={(e) => { looseFileOrganizeDnd.handleDragStart(e); handleIdeaClipDragStart(e); }}
              onDragEnd={(e) => { if (!looseFileOrganizeDnd.handleDragEnd(e)) handleIdeaClipDragEnd(e); }}
              onDragCancel={() => { looseFileOrganizeDnd.handleDragCancel(); setActiveIdeaClip(null); }}
            >
            <div className="bg-[#181C26] rounded-xl border border-white/5 overflow-hidden flex h-[560px] relative">

              {/* Column 1 — Ideas list */}
              <div
                className={cn('w-52 shrink-0 border-r border-white/5 flex flex-col transition-colors', ideasColumnDrop.isOver && NATIVE_DROP_COLUMN_CLASS)}
                {...ideasColumnDrop.handlers}
              >
                <div className="px-3 py-2 text-[10px] uppercase tracking-tighter text-muted-foreground font-bold border-b border-white/5 bg-white/[0.02] flex items-center justify-between group/ideasheader">
                  <span>Ideas</span>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <button className="opacity-0 group-hover/ideasheader:opacity-100 hover:text-primary transition-all p-0.5">
                        <Plus size={12} />
                      </button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="bg-popover border-border min-w-[160px]">
                      <DropdownMenuItem
                        className="text-xs cursor-pointer"
                        onClick={() => { setNewIdeaName(''); setIsNewIdeaOpen(true); }}
                      >
                        New Idea
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        className="text-xs cursor-pointer"
                        onClick={() => { setUploadMode('band-loose'); setIsUploadOpen(true); }}
                      >
                        Upload Files
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
                <IdeasShelfBackgroundDropZone
                  onBlankClick={() => { if (selectedFile || previewLooseFile) previewBandLooseFile(null); }}
                  // pb-12: a ~48px blank band after the last row, so an overflowing list
                  // still has a comfortable click-to-deselect / make-loose drop target.
                  // Padding is the wrapper itself, so it counts as blank space.
                  className="flex-1 overflow-y-auto px-2 pt-2 pb-12 space-y-1 transition-colors [&::-webkit-scrollbar]:w-1 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-white/10 [&::-webkit-scrollbar-track]:bg-transparent">
                  {filteredFiles.length === 0 && unassignedLooseFiles.length === 0 && (
                    <p className="text-[10px] text-muted-foreground/40 italic text-center mt-8 px-2 uppercase tracking-widest leading-relaxed">No ideas yet — create one</p>
                  )}
                  {filteredFiles.map(idea => (
                    <IdeaListRow
                      key={idea.id}
                      idea={idea}
                      isSelected={selectedFile?.id === idea.id}
                      onSelect={() => selectIdea(idea)}
                      onFileDrop={(files) => { void handleIdeaRowFileDrop(files, idea); }}
                      onDelete={() => openLibraryDelete(idea)}
                    />
                  ))}
                  {unassignedLooseFiles.map(lf => (
                    <LooseFileRow
                      key={lf.id}
                      looseFile={lf}
                      songId={null}
                      isSelected={previewLooseFile?.id === lf.id}
                      onClick={() => previewBandLooseFile(lf)}
                      onDeleted={() => setPreviewLooseFile(prev => (prev?.id === lf.id ? null : prev))}
                    />
                  ))}
                </IdeasShelfBackgroundDropZone>
              </div>

              {/* Column 2 — Files (flat list across the Idea's auto-created Folder) */}
              <IdeaFilesColumnDropZone
                selectedInstrument={selectedInstrument}
                disabled={!!previewLooseFile}
                // OS-file drops land in the selected Idea. While a loose-file preview
                // is showing, Column 2 is no destination: preventDefault still runs
                // (so the browser never opens the file), but no highlight, no upload
                // and no toast — Column 1 is where loose files are dropped.
                className={cn('flex-1 flex flex-col transition-colors', ideaFilesColumnDrop.isOver ? NATIVE_DROP_COLUMN_CLASS : 'bg-black/20')}
                nativeDropHandlers={ideaFilesColumnDrop.handlers}
              >
                <div className="px-3 h-8 flex items-center justify-between border-b border-white/5 bg-white/[0.02] shrink-0">
                  <span className="text-[10px] uppercase tracking-tighter text-muted-foreground font-bold">Files</span>
                  {/* Follows the selection, like an OS-file drop onto this column: into
                      the selected Idea (named on the button), or band-wide into Column 1
                      when no Idea is selected (nothing selected, or a loose-file preview). */}
                  <button
                    onClick={() => { setUploadMode(selectedFile ? 'placed' : 'band-loose'); setIsUploadOpen(true); }}
                    title={selectedFile ? `Upload to ${selectedFile.name}` : 'Upload'}
                    className="flex items-center gap-1 min-w-0 max-w-[60%] text-[10px] bg-primary/10 text-primary border border-primary/20 hover:bg-primary/20 transition-colors rounded px-2 py-1 font-bold"
                  >
                    <Upload size={10} className="shrink-0" />
                    <span className="truncate">{selectedFile ? `Upload to ${selectedFile.name}` : 'Upload'}</span>
                  </button>
                </div>
                <div className="flex-1 overflow-y-auto p-3 space-y-2 [&::-webkit-scrollbar]:w-1 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-white/10 [&::-webkit-scrollbar-track]:bg-transparent">
                  {previewLooseFile ? (
                    // A loose file has no bucket-clip card of its own — this is a
                    // one-off preview, not part of any Idea's flat list, so it takes
                    // priority over the normal selected-Idea view below.
                    <div className="space-y-2">
                      <div className="flex items-center justify-between px-0.5">
                        <span className="text-[10px] uppercase tracking-widest text-muted-foreground/50">
                          Preview — drag onto an Idea to file it
                        </span>
                        <button
                          onClick={() => setPreviewLooseFile(null)}
                          className="text-muted-foreground/50 hover:text-white transition-colors p-0.5"
                        >
                          <X size={12} />
                        </button>
                      </div>
                      <IdeaLooseFilePreviewCard
                        looseFile={previewLooseFile}
                        onMoreInfo={() => looseFileInfo.open(livePreviewLooseFile ?? previewLooseFile)}
                        onAddNote={() => looseFileInfo.open(livePreviewLooseFile ?? previewLooseFile, { focusNotes: true })}
                        onAddToSong={() => {
                          setAddToSongClip(looseFileAsApiClip(previewLooseFile));
                          setAddToSongSourceIsLoose(true);
                        }}
                        onPromoteToSong={() => {
                          const clip = looseFileAsApiClip(previewLooseFile);
                          setPromoteClip(clip);
                          setPromoteSourceIsLoose(true);
                          setPromoteSongName(clip.name.replace(/\.[^.]+$/, ''));
                          setPromoteInstrument(settings?.defaultInstruments?.[0] ?? DEFAULT_INSTRUMENTS[0]);
                          setPromoteSection(settings?.defaultSections?.[0] ?? DEFAULT_SECTIONS[0]);
                        }}
                        onDelete={() => {
                          const deletedId = previewLooseFile.id;
                          deletePreviewLooseFile.mutate(
                            { looseFileId: deletedId, songId: previewLooseFile.songId },
                            { onSuccess: () => setPreviewLooseFile(prev => (prev?.id === deletedId ? null : prev)) }
                          );
                        }}
                      >
                        <WaveformPlayerCard
                          src={previewLooseFile.src}
                          name={previewLooseFile.name}
                          duration={previewLooseFile.duration}
                          isFinal={false}
                          waveformHeight={20}
                        >
                          {(livePreviewLooseFile?.commentCount ?? 0) > 0 && (
                            <CornerBadge
                              variant="comment"
                              corner="bottom-right"
                              hasUnread={hasUnreadComments(livePreviewLooseFile?.latestOthersCommentAt, viewedComments[previewLooseFile.id])}
                              onClick={() => looseFileInfo.open(livePreviewLooseFile ?? previewLooseFile, { focusComments: true })}
                            />
                          )}
                        </WaveformPlayerCard>
                      </IdeaLooseFilePreviewCard>
                    </div>
                  ) : !selectedFile ? (
                    <p className="text-[10px] text-muted-foreground/40 italic text-center mt-10 px-3 uppercase tracking-widest leading-relaxed">
                      Select an idea to view files
                    </p>
                  ) : (() => {
                    // Flattened across every track/idea the song currently has — normally
                    // exactly one (see ensureIdeaDefaultFolder), but this stays correct
                    // even for a legacy idea that somehow ended up with more than one.
                    // getBucket returns clips in no particular order (no ORDER BY), so
                    // sort here: by name, case-insensitive and natural ("take 2" before
                    // "take 10"), ties broken by createdAt (ISO strings sort correctly).
                    const clips = fileBucket
                      .flatMap(t => t.ideas.flatMap(i => i.clips))
                      .sort((a, b) =>
                        IDEA_FILE_NAME_COLLATOR.compare(a.name, b.name) || a.createdAt.localeCompare(b.createdAt));
                    if (clips.length === 0 && selectedFileLooseFiles.length === 0) return (
                      <div className={cn(
                        'flex flex-col items-center justify-start pt-4 border-2 border-dashed rounded-lg transition-colors mx-1',
                        ideaFilesColumnDrop.isOver ? 'border-primary/50 bg-primary/5' : 'border-white/8'
                      )}>
                        <Upload size={20} className={cn('mb-3', ideaFilesColumnDrop.isOver ? 'text-primary/60' : 'text-white/15')} />
                        <p className={cn('text-[10px] uppercase tracking-widest mb-1', ideaFilesColumnDrop.isOver ? 'text-primary/70' : 'text-muted-foreground/50')}>
                          No files yet
                        </p>
                        <p className="text-[10px] text-muted-foreground/30">Drop audio files or use Upload above</p>
                      </div>
                    );
                    return (
                      <>
                        {/* Files uploaded to this Idea before being organized (legacy —
                            new uploads always attach directly, see UploadModal below).
                            Clicking one loads its preview above; dropping one anywhere
                            in this column organizes it into the flat list, same drop
                            zone the column itself already is. */}
                        {selectedFileLooseFiles.map(lf => (
                          <LooseFileRow
                            key={lf.id}
                            looseFile={lf}
                            songId={selectedFile.id}
                            onClick={() => setPreviewLooseFile(lf)}
                            onDeleted={() => setPreviewLooseFile(prev => (prev?.id === lf.id ? null : prev))}
                          />
                        ))}
                        {clips.map(clip => (
                          <IdeaClipCard
                            key={clip.id}
                            clip={clip}
                            sourceSongId={selectedFile.id}
                            onMoreInfo={() => openClipInfo(clip)}
                            onAddNote={() => openClipInfo(clip, { focusNotes: true })}
                            onAddToSong={() => setAddToSongClip(clip)}
                            onPromoteToSong={() => {
                              setPromoteClip(clip);
                              setPromoteSongName(clip.name.replace(/\.[^.]+$/, ''));
                              setPromoteInstrument(settings?.defaultInstruments?.[0] ?? DEFAULT_INSTRUMENTS[0]);
                              setPromoteSection(settings?.defaultSections?.[0] ?? DEFAULT_SECTIONS[0]);
                            }}
                            onRemoveFromIdea={() => makeIdeaClipLoose(clip.id, selectedFile.id)}
                            onDelete={() => deleteIdeaClip.mutate({ clipId: clip.id, songId: selectedFile.id })}
                          >
                            {(cardRef) => (
                            <WaveformPlayerCard src={clip.src} name={clip.name} duration={clip.duration} isFinal={clip.isFinal} waveformHeight={20} cardRef={cardRef}>
                              {clipNotesBadge(clip)}
                              {clip.addedToSongs && clip.addedToSongs.length > 0 && (
                                <div className={cn('flex flex-wrap gap-1 px-2.5 pb-1.5 pt-0.5 border-t border-white/[0.04]', clipCommentSummary[clip.id] && 'pr-6')}>
                                  {clip.addedToSongs.map((a, i) => (
                                    <span key={i} className="text-[9px] font-bold tracking-tight bg-primary/15 text-primary border border-primary/25 rounded-sm px-1.5 py-0.5 max-w-[120px] truncate">
                                      {a.songName}
                                    </span>
                                  ))}
                                </div>
                              )}
                            </WaveformPlayerCard>
                            )}
                          </IdeaClipCard>
                        ))}
                      </>
                    );
                  })()}
                </div>
              </IdeaFilesColumnDropZone>

            </div>
            <LooseFileDragOverlay clip={looseFileOrganizeDnd.activeDrag ?? activeIdeaClip} />
            </DndContext>
            ) : (
            /* Albums — 2-column browser */
            <div className="bg-[#181C26] rounded-xl border border-white/5 overflow-hidden flex h-[560px]">

              {/* Column 1 — Albums list */}
              <div className="w-56 shrink-0 border-r border-white/5 flex flex-col">
                <div className="px-3 py-2 text-[10px] uppercase tracking-tighter text-muted-foreground font-bold border-b border-white/5 bg-white/[0.02] flex items-center justify-between group/albumsheader">
                  <span>Albums</span>
                  <button
                    onClick={() => { setNewAlbumName(''); setAddAlbumError(null); setIsAddAlbumOpen(true); }}
                    className="opacity-0 group-hover/albumsheader:opacity-100 hover:text-primary transition-all p-0.5"
                  >
                    <Plus size={12} />
                  </button>
                </div>
                <div className="flex-1 overflow-y-auto p-2 space-y-1 [&::-webkit-scrollbar]:w-1 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-white/10 [&::-webkit-scrollbar-track]:bg-transparent">
                  {albumList.length === 0 ? (
                    <p className="text-[10px] text-muted-foreground/40 italic text-center mt-8 px-2 uppercase tracking-widest leading-relaxed">No albums yet — create one</p>
                  ) : albumList.map(album => (
                    <ContextMenu key={album.id}>
                      <ContextMenuTrigger asChild>
                        <button
                          onClick={() => {
                            const s = `tab=files&filter=albums&albumId=${album.id}`;
                            appliedAlbumSearchRef.current = s;
                            setSelectedAlbum(album);
                            setLocation(`/?${s}`);
                          }}
                          className={cn(
                            'w-full flex items-center justify-between p-2 rounded text-xs transition-all',
                            selectedAlbum?.id === album.id
                              ? 'bg-primary/20 text-primary shadow-[inset_0_0_10px_rgba(212,175,55,0.05)]'
                              : 'text-muted-foreground hover:bg-white/5 hover:text-white'
                          )}
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <Disc size={13} className="shrink-0" />
                            <span className="font-bold tracking-tight truncate">{album.name}</span>
                          </div>
                          <span className="text-[10px] text-white/30 shrink-0 ml-1">{album.songCount}</span>
                        </button>
                      </ContextMenuTrigger>
                      <ContextMenuContent className="bg-[#0c0c0e] border-white/10 min-w-[150px] shadow-xl">
                        <ContextMenuItem
                          className="text-xs cursor-pointer flex items-center gap-2"
                          onClick={() => { setRenameAlbumName(album.name); setRenameAlbumError(null); setSelectedAlbum(album); setIsRenameAlbumOpen(true); }}
                        >
                          <Pencil size={13} /> Rename
                        </ContextMenuItem>
                        <ContextMenuSeparator className="bg-white/5" />
                        <ContextMenuItem
                          className="text-xs cursor-pointer text-red-400 focus:text-red-400 flex items-center gap-2"
                          onClick={() => setDeleteAlbumId(album.id)}
                        >
                          <Trash2 size={13} /> Delete Album
                        </ContextMenuItem>
                      </ContextMenuContent>
                    </ContextMenu>
                  ))}
                </div>
              </div>

              {/* Column 2 — Tracklist */}
              <div className="flex-1 flex flex-col bg-black/10">
                <div className="px-3 py-2 text-[10px] uppercase tracking-tighter text-muted-foreground font-bold border-b border-white/5 bg-white/[0.02] flex items-center justify-between group/tracklistheader">
                  <span>Tracklist</span>
                  {selectedAlbum && (
                    <button
                      onClick={openAlbumSongPicker}
                      className="opacity-0 group-hover/tracklistheader:opacity-100 hover:text-primary transition-all p-0.5"
                    >
                      <Plus size={12} />
                    </button>
                  )}
                </div>
                <div className="flex-1 overflow-y-auto p-2 space-y-1 [&::-webkit-scrollbar]:w-1 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-white/10 [&::-webkit-scrollbar-track]:bg-transparent">
                  {!selectedAlbum ? (
                    <p className="text-[10px] text-muted-foreground/40 italic text-center mt-10 px-4 uppercase tracking-widest leading-relaxed">Select an album</p>
                  ) : albumSongList.length === 0 ? (
                    <div className="flex flex-col items-center justify-center h-full py-10 px-4 gap-3">
                      <Button
                        onClick={openAlbumSongPicker}
                        className="h-9 px-4 bg-primary text-black hover:bg-primary/90 font-bold text-xs flex items-center gap-2"
                      >
                        <Plus size={14} /> Add songs
                      </Button>
                      <p className="text-[10px] text-muted-foreground/40 italic text-center uppercase tracking-widest leading-relaxed">or right-click any song in the Songs browser</p>
                    </div>
                  ) : albumSongList.map((song, idx) => (
                    <ContextMenu key={song.id}>
                      <ContextMenuTrigger asChild>
                        <button
                          onClick={() => setLocation(`/?tab=files&filter=songs&songId=${song.id}`)}
                          className="w-full flex items-center gap-2 p-2 rounded text-xs text-muted-foreground hover:bg-white/5 hover:text-white transition-all"
                        >
                          <span className="text-[10px] text-white/25 w-4 shrink-0 text-right">{idx + 1}.</span>
                          <Music2 size={12} className="shrink-0" />
                          <span className="font-medium truncate">{song.name}</span>
                        </button>
                      </ContextMenuTrigger>
                      <ContextMenuContent className="bg-[#0c0c0e] border-white/10 min-w-[150px] shadow-xl">
                        <ContextMenuItem
                          className="text-xs cursor-pointer flex items-center gap-2"
                          disabled={idx === 0}
                          onClick={() => moveAlbumSongMutation.mutate({ albumId: selectedAlbum.id, songId: song.id, direction: 'up' })}
                        >
                          <ArrowUp size={13} /> Move Up
                        </ContextMenuItem>
                        <ContextMenuItem
                          className="text-xs cursor-pointer flex items-center gap-2"
                          disabled={idx === albumSongList.length - 1}
                          onClick={() => moveAlbumSongMutation.mutate({ albumId: selectedAlbum.id, songId: song.id, direction: 'down' })}
                        >
                          <ArrowDown size={13} /> Move Down
                        </ContextMenuItem>
                        <ContextMenuSeparator className="bg-white/5" />
                        <ContextMenuItem
                          className="text-xs cursor-pointer text-white/60"
                          onClick={() => removeSongFromAlbumMutation.mutate({ albumId: selectedAlbum.id, songId: song.id })}
                        >
                          Remove from Album
                        </ContextMenuItem>
                      </ContextMenuContent>
                    </ContextMenu>
                  ))}
                </div>
              </div>

            </div>
            )}

            {infoClip && (
              <ClipInfoWindow
                clip={{
                  id: infoClip.id,
                  name: infoClip.name,
                  type: 'audio',
                  color: '#D4AF37',
                  start: 0,
                  duration: infoClip.duration,
                  src: infoClip.src ?? undefined,
                  isFinal: infoClip.isFinal,
                  metadata: infoClip.metadata ?? undefined,
                }}
                trackColor={trackDisplayColor(fileBucket.find(t => t.ideas.some(i => i.id === infoClip.ideaId)))}
                open={true}
                onOpenChange={open => { if (!open) { setInfoClip(null); setInfoFocusNotes(false); setInfoFocusComments(false); } }}
                bucketClipId={infoClip.id}
                songId={selectedFile?.id ?? 'patchbay-default'}
                focusNotes={infoFocusNotes}
                focusComments={infoFocusComments}
              />
            )}
          </div>
        )}

      </main>

      {/* Add to Song Modal */}
      <Dialog open={!!addToSongClip} onOpenChange={open => { if (!open) closeAddToSongModal(); }}>
        <DialogContent className="bg-[#0c0c0e] border-primary/20 max-w-sm">
          <DialogHeader>
            <DialogTitle className="text-sm uppercase tracking-[0.2em] font-heading font-bold text-white">
              Add to Song
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-4 pt-2">
            {addToSongClip && (
              <p className="text-xs text-muted-foreground truncate">
                Copying <span className="text-white/80 font-medium">{addToSongClip.name}</span> to a song destination.
              </p>
            )}
            <div className="space-y-1.5">
              <Label className="text-xs font-bold uppercase tracking-widest text-muted-foreground">Song</Label>
              <Select
                value={destSongId}
                onValueChange={v => { setDestSongId(v); setDestInstrumentId(''); setDestSectionId(''); setAddToSongDuplicateError(null); }}
              >
                <SelectTrigger className="bg-black/40 border-white/10 text-xs h-9 focus:ring-primary/50">
                  <SelectValue placeholder="Select a song…" />
                </SelectTrigger>
                <SelectContent className="bg-[#0c0c0e] border-white/10">
                  {songs.filter(s => s.type === 'song' || !s.type).map(s => (
                    <SelectItem key={s.id} value={s.id} className="text-xs focus:bg-white/8 focus:text-white">
                      {s.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs font-bold uppercase tracking-widest text-muted-foreground">Track</Label>
              <Select
                value={destInstrumentId}
                onValueChange={v => { setDestInstrumentId(v); setDestSectionId(''); setAddToSongDuplicateError(null); }}
                disabled={!destSongId || destBucket.length === 0}
              >
                <SelectTrigger className="bg-black/40 border-white/10 text-xs h-9 focus:ring-primary/50">
                  <SelectValue placeholder={destSongId ? 'Select a track…' : 'Select a song first'} />
                </SelectTrigger>
                <SelectContent className="bg-[#0c0c0e] border-white/10">
                  {destBucket.map(t => (
                    <SelectItem key={t.id} value={t.id} className="text-xs focus:bg-white/8 focus:text-white">
                      {t.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs font-bold uppercase tracking-widest text-muted-foreground">Section</Label>
              <Select
                value={destSectionId}
                onValueChange={v => { setDestSectionId(v); setAddToSongDuplicateError(null); }}
                disabled={!destInstrumentId}
              >
                <SelectTrigger className="bg-black/40 border-white/10 text-xs h-9 focus:ring-primary/50">
                  <SelectValue placeholder={destInstrumentId ? 'Select a section…' : 'Select a track first'} />
                </SelectTrigger>
                <SelectContent className="bg-[#0c0c0e] border-white/10">
                  {(destBucket.find(t => t.id === destInstrumentId)?.ideas ?? []).map(idea => (
                    <SelectItem key={idea.id} value={idea.id} className="text-xs focus:bg-white/8 focus:text-white">
                      {idea.sectionName}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          {addToSongDuplicateError && (
            <p className="text-xs text-red-400 bg-red-950/30 border border-red-900/40 rounded-md px-3 py-2 mt-2 leading-snug">
              {addToSongDuplicateError}
            </p>
          )}
          <DialogFooter className="pt-4">
            <Button
              type="button"
              variant="outline"
              className="border-white/10 hover:bg-white/5 text-xs"
              onClick={closeAddToSongModal}
            >
              Cancel
            </Button>
            <Button
              onClick={handleAddToSong}
              disabled={!destSectionId || isAddingToSong}
              className="bg-primary text-black hover:bg-primary/90 font-bold text-xs"
            >
              {isAddingToSong ? 'Adding…' : 'Add to Song'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Promote to Song Modal */}
      <Dialog open={!!promoteClip} onOpenChange={open => { if (!open) closePromoteModal(); }}>
        <DialogContent className="bg-[#0c0c0e] border-primary/20 max-w-sm">
          <DialogHeader>
            <DialogTitle className="text-sm uppercase tracking-[0.2em] font-heading font-bold text-white">
              Promote to Song
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-4 pt-2">
            {promoteClip && (
              <p className="text-xs text-muted-foreground truncate">
                Creating a new song from <span className="text-white/80 font-medium">{promoteClip.name}</span>
              </p>
            )}
            <div className="space-y-1.5">
              <Label className="text-xs font-bold uppercase tracking-widest text-muted-foreground">Song Name</Label>
              <Input
                autoFocus
                value={promoteSongName}
                onChange={e => setPromoteSongName(e.target.value)}
                placeholder="e.g. Neon Static"
                className="bg-black/40 border-white/10 text-xs h-9 focus-visible:ring-primary/50"
              />
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs font-bold uppercase tracking-widest text-muted-foreground">Place in Track</Label>
              <Select value={promoteInstrument} onValueChange={setPromoteInstrument}>
                <SelectTrigger className="bg-black/40 border-white/10 text-xs h-9 focus:ring-primary/50">
                  <SelectValue placeholder="Select a track…" />
                </SelectTrigger>
                <SelectContent className="bg-[#0c0c0e] border-white/10">
                  {(settings?.defaultInstruments ?? DEFAULT_INSTRUMENTS).map((instr: string) => (
                    <SelectItem key={instr} value={instr} className="text-xs focus:bg-white/8 focus:text-white">
                      {instr}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs font-bold uppercase tracking-widest text-muted-foreground">Place in Section</Label>
              <Select value={promoteSection} onValueChange={setPromoteSection}>
                <SelectTrigger className="bg-black/40 border-white/10 text-xs h-9 focus:ring-primary/50">
                  <SelectValue placeholder="Select a section…" />
                </SelectTrigger>
                <SelectContent className="bg-[#0c0c0e] border-white/10">
                  {(settings?.defaultSections ?? DEFAULT_SECTIONS).map((sect: string) => (
                    <SelectItem key={sect} value={sect} className="text-xs focus:bg-white/8 focus:text-white">
                      {sect}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <DialogFooter className="pt-4">
            <Button
              type="button"
              variant="outline"
              className="border-white/10 hover:bg-white/5 text-xs"
              onClick={closePromoteModal}
            >
              Cancel
            </Button>
            <Button
              onClick={handlePromoteToSong}
              disabled={!promoteSongName.trim() || !promoteInstrument || !promoteSection || isPromoting}
              className="bg-primary text-black hover:bg-primary/90 font-bold text-xs"
            >
              {isPromoting ? 'Promoting…' : 'Promote to Song'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Upload Modal — always mounted, not gated on selectedFile: 'band-loose' mode
          (Ideas shelf Column 1's "Upload Files") must work with no Idea selected at
          all, so it can't depend on a selection existing to have somewhere to attach
          to. songId is omitted entirely for 'band-loose' — selection state must never
          affect this mode, even when an Idea happens to be selected.
          Finder drops upload without it (startDropUpload); a drop opens it only
          through a video's "Extract audio" action, whose request overrides the
          selection-driven props with the drop's destination preset. */}
      <UploadModal
        open={isUploadOpen || !!extractAudio.request}
        onOpenChange={(open) => { setIsUploadOpen(open); if (!open) extractAudio.clear(); }}
        songId={uploadMode === 'band-loose' ? undefined : selectedFile?.id}
        mode={uploadMode}
        defaultIdeaId={selectedSection?.id}
        defaultInstrumentName={filesFilter === 'ideas' ? (selectedFile?.name ?? '') : (selectedInstrument?.name ?? '')}
        defaultSectionName={filesFilter === 'ideas' ? undefined : selectedSection?.sectionName}
        songType={filesFilter === 'ideas' ? 'idea' : 'song'}
        {...(extractAudio.request ? extractAudioModalProps(extractAudio.request) : {})}
        onUploadSuccess={({ mode, destTrackId, destIdeaId }) => {
          if (filesFilter === 'ideas') queryClient.invalidateQueries({ queryKey: ['songs'] });
          // A drop's "Extract audio" upload never moves the selection.
          if (extractAudio.request) return;
          // Songs quick-browser: a placed upload's destination can differ from the
          // selection (the Upload button's Destination dropdown), so follow it — select
          // its Track and Section from fresh bucket data, as MediaBucket does — so the
          // landed files are on screen and their landing flash can play.
          if (filesFilter !== 'songs' || mode !== 'placed' || !destTrackId || !selectedFile) return;
          const songId = selectedFile.id;
          queryClient.fetchQuery<ApiTrack[]>({ queryKey: bucketKeys.bucket(songId), queryFn: () => fetchBucket(songId) })
            .then(fresh => {
              const track = fresh.find(t => t.id === destTrackId);
              if (track) selectSongsTrackAndSection(track, track.ideas.find(i => i.id === destIdeaId) ?? null);
            })
            .catch(err => console.error('[upload] follow destination failed:', err));
        }}
      />

      {/* Choice Modal — Song / Idea / Album */}
      <Dialog open={isChoiceOpen} onOpenChange={setIsChoiceOpen}>
        <DialogContent className="bg-[#0c0c0e] border-primary/20 max-w-lg">
          <DialogHeader>
            <DialogTitle className="text-sm uppercase tracking-[0.2em] font-heading font-bold text-white">
              Create new…
            </DialogTitle>
          </DialogHeader>
          <div className="grid grid-cols-3 gap-4 pt-2 pb-1">
            <button
              onClick={() => { setIsChoiceOpen(false); setCreateSongSource('header'); openProjectModal(); }}
              className="flex flex-col items-center gap-3 rounded-md border-2 border-white/5 bg-white/[0.02] p-5 text-left hover:border-primary/50 hover:bg-primary/5 transition-all cursor-pointer group"
            >
              <div className="w-10 h-10 rounded-lg bg-primary/10 border border-primary/20 flex items-center justify-center group-hover:border-primary/40 transition-colors">
                <Music2 size={20} className="text-primary/70" />
              </div>
              <div>
                <p className="text-sm font-bold text-white text-center mb-1">Song</p>
                <p className="text-[11px] text-muted-foreground text-center leading-snug">A structured project with timeline, sections, and production tracking</p>
              </div>
            </button>
            <button
              onClick={() => { setIsChoiceOpen(false); setIsNewIdeaOpen(true); }}
              className="flex flex-col items-center gap-3 rounded-md border-2 border-white/5 bg-white/[0.02] p-5 text-left hover:border-primary/50 hover:bg-primary/5 transition-all cursor-pointer group"
            >
              <div className="w-10 h-10 rounded-lg bg-primary/10 border border-primary/20 flex items-center justify-center group-hover:border-primary/40 transition-colors">
                <Lightbulb size={20} className="text-primary/70" />
              </div>
              <div>
                <p className="text-sm font-bold text-white text-center mb-1">Idea</p>
                <p className="text-[11px] text-muted-foreground text-center leading-snug">A free-form bucket to capture loose ideas and inspiration</p>
              </div>
            </button>
            <button
              onClick={() => { setIsChoiceOpen(false); setIsAddAlbumOpen(true); }}
              className="flex flex-col items-center gap-3 rounded-md border-2 border-white/5 bg-white/[0.02] p-5 text-left hover:border-primary/50 hover:bg-primary/5 transition-all cursor-pointer group"
            >
              <div className="w-10 h-10 rounded-lg bg-primary/10 border border-primary/20 flex items-center justify-center group-hover:border-primary/40 transition-colors">
                <Disc size={20} className="text-primary/70" />
              </div>
              <div>
                <p className="text-sm font-bold text-white text-center mb-1">Album</p>
                <p className="text-[11px] text-muted-foreground text-center leading-snug">An ordered collection of songs — an album, EP, or demo</p>
              </div>
            </button>
          </div>
        </DialogContent>
      </Dialog>

      {/* Album Song Picker */}
      <Dialog open={isAlbumSongPickerOpen} onOpenChange={open => {
        if (!open) { setIsAlbumSongPickerOpen(false); setAlbumSongPickerSearch(''); setAlbumSongPickerSelected(new Set()); }
      }}>
        <DialogContent className="bg-[#0c0c0e] border-primary/20 max-w-sm">
          <DialogHeader>
            <DialogTitle className="text-sm uppercase tracking-[0.2em] font-heading font-bold text-white">
              Add songs to {selectedAlbum?.name}
            </DialogTitle>
          </DialogHeader>
          <Input
            autoFocus
            placeholder="Search songs…"
            value={albumSongPickerSearch}
            onChange={e => setAlbumSongPickerSearch(e.target.value)}
            className="bg-black/40 border-white/10 text-sm h-9 focus-visible:ring-primary/50"
          />
          <div className="max-h-80 overflow-y-auto space-y-0.5 [&::-webkit-scrollbar]:w-1 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-white/10 [&::-webkit-scrollbar-track]:bg-transparent">
              {(() => {
                const pickerSongs = songs.filter(s => s.type === 'song' || !s.type);
                const albumSongIds = new Set(albumSongList.map(s => s.id));
                const filtered = pickerSongs.filter(s =>
                  s.name.toLowerCase().includes(albumSongPickerSearch.toLowerCase())
                );
                if (filtered.length === 0) {
                  return <p className="text-xs text-muted-foreground text-center py-6">No songs match</p>;
                }
                return filtered.map(song => {
                  const alreadyIn = albumSongIds.has(song.id);
                  const checked = alreadyIn || albumSongPickerSelected.has(song.id);
                  return (
                    <button
                      key={song.id}
                      disabled={alreadyIn}
                      onClick={() => {
                        if (alreadyIn) return;
                        setAlbumSongPickerSelected(prev => {
                          const next = new Set(prev);
                          if (next.has(song.id)) next.delete(song.id); else next.add(song.id);
                          return next;
                        });
                      }}
                      className={cn(
                        'w-full flex items-center gap-3 px-2 py-2 rounded text-xs text-left transition-colors',
                        alreadyIn ? 'opacity-50 cursor-default' : 'hover:bg-white/5 cursor-pointer'
                      )}
                    >
                      <div className={cn(
                        'w-4 h-4 shrink-0 rounded border flex items-center justify-center transition-colors',
                        checked ? 'bg-primary border-primary' : 'border-white/20 bg-transparent'
                      )}>
                        {checked && <Check size={10} className="text-black" strokeWidth={3} />}
                      </div>
                      <span className={cn('flex-1 truncate font-medium', alreadyIn ? 'text-muted-foreground' : 'text-white')}>
                        {song.name}
                      </span>
                      {alreadyIn && <span className="text-[10px] text-muted-foreground/50 italic shrink-0">already added</span>}
                    </button>
                  );
                });
              })()}
          </div>
          <DialogFooter className="pt-2">
            <Button
              type="button"
              variant="outline"
              className="border-white/10 hover:bg-white/5 text-xs"
              onClick={() => setIsAlbumSongPickerOpen(false)}
            >
              Cancel
            </Button>
            <Button
              onClick={handleAddSongsToAlbum}
              disabled={albumSongPickerSelected.size === 0 || albumSongPickerAdding}
              className="bg-primary text-black hover:bg-primary/90 font-bold text-xs"
            >
              {albumSongPickerAdding
                ? 'Adding…'
                : albumSongPickerSelected.size === 0
                  ? 'Add songs'
                  : `Add ${albumSongPickerSelected.size} song${albumSongPickerSelected.size === 1 ? '' : 's'}`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* New Idea Dialog */}
      <Dialog open={isNewIdeaOpen} onOpenChange={open => { if (!open) { setIsNewIdeaOpen(false); setNewIdeaName(''); } }}>
        <DialogContent className="bg-[#0c0c0e] border-primary/20 max-w-sm">
          <DialogHeader>
            <DialogTitle className="text-sm uppercase tracking-[0.2em] font-heading font-bold text-white">
              New Idea
            </DialogTitle>
          </DialogHeader>
          <form
            onSubmit={e => { e.preventDefault(); if (newIdeaName.trim()) createIdea.mutate(); }}
            className="space-y-4 pt-2"
          >
            <div className="space-y-2">
              <Label className="text-xs font-bold uppercase tracking-widest text-muted-foreground">Name</Label>
              <Input
                autoFocus
                placeholder="e.g. Summer Riff Ideas"
                value={newIdeaName}
                onChange={e => setNewIdeaName(e.target.value)}
                className="bg-black/40 border-white/10 text-sm focus-visible:ring-primary/50"
              />
            </div>
            <DialogFooter className="pt-2">
              <Button
                type="button"
                variant="outline"
                className="border-white/10 hover:bg-white/5 text-xs"
                onClick={() => { setIsNewIdeaOpen(false); setNewIdeaName(''); }}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={!newIdeaName.trim() || createIdea.isPending}
                className="bg-primary text-black hover:bg-primary/90 font-bold text-xs"
              >
                {createIdea.isPending ? 'Creating…' : 'Create'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* New Project Dialog */}
      <Dialog open={isNewProjectOpen} onOpenChange={open => { if (!open) closeModal(); }}>
        <DialogContent className="bg-[#0c0c0e] border-primary/20 max-w-md">
          <DialogHeader>
            <DialogTitle className="text-sm uppercase tracking-[0.2em] font-heading font-bold text-white">
              New Project
            </DialogTitle>
          </DialogHeader>
          <form onSubmit={handleCreate} className="space-y-4 pt-2">
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-2 col-span-2 sm:col-span-1">
                <Label className="text-xs font-bold uppercase tracking-widest text-muted-foreground">Song Name</Label>
                <Input
                  autoFocus
                  placeholder="e.g. Midnight Horizon"
                  value={newName}
                  onChange={e => setNewName(e.target.value)}
                  className="bg-black/40 border-white/10 text-sm focus-visible:ring-primary/50"
                />
              </div>
              <div className="space-y-2 col-span-2 sm:col-span-1">
                <Label className="text-xs font-bold uppercase tracking-widest text-muted-foreground">BPM</Label>
                <Input
                  type="number"
                  min={SONG_BPM_MIN}
                  max={SONG_BPM_MAX}
                  placeholder="120"
                  value={newBpm}
                  onChange={e => setNewBpm(e.target.value)}
                  onBlur={() => { const v = clampSongBpm(newBpm); setNewBpm(v == null ? '' : String(v)); }}
                  className="bg-black/40 border-white/10 text-sm focus-visible:ring-primary/50"
                />
              </div>
            </div>

            <EditableTagList
              label="Tracks"
              items={newInstruments}
              onChange={setNewInstruments}
            />

            <EditableTagList
              label="Sections"
              items={newSections}
              onChange={setNewSections}
            />

            <DialogFooter className="pt-2">
              <Button
                type="button"
                variant="outline"
                className="border-white/10 hover:bg-white/5 text-xs"
                onClick={closeModal}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={!newName.trim() || createSong.isPending}
                className="bg-primary text-black hover:bg-primary/90 font-bold text-xs"
              >
                {createSong.isPending ? 'Creating…' : 'Create'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <AddInstrumentModal
        open={isAddInstrumentOpen}
        onOpenChange={(open) => {
          setIsAddInstrumentOpen(open);
          if (!open) { setNewInstrumentName(''); setAddInstrumentError(null); }
        }}
        value={newInstrumentName}
        onChange={setNewInstrumentName}
        onClearError={() => setAddInstrumentError(null)}
        onSubmit={() => {
          const name = newInstrumentName.trim();
          if (fileBucket.some(t => t.name.trim().toLowerCase() === name.toLowerCase())) {
            setAddInstrumentError('A track with this name already exists');
            return;
          }
          const hiddenMatch = dashboardHiddenTracks.find(t => t.name.trim().toLowerCase() === name.toLowerCase());
          if (hiddenMatch) {
            setAddInstrumentError(`A track named "${name}" already exists. It's currently hidden — restore it using the option below.`);
            return;
          }
          setAddInstrumentError(null);
          addInstrumentSongMutation.mutate(name);
        }}
        isPending={addInstrumentSongMutation.isPending}
        error={addInstrumentError}
        hiddenTracks={dashboardHiddenTracks}
        onRestoreTrack={(id) => restoreTrackSongMutation.mutate(id)}
        isRestoring={restoreTrackSongMutation.isPending}
      />

      <AddSectionModal
        open={isAddSectionOpen}
        onOpenChange={(open) => {
          setIsAddSectionOpen(open);
          if (!open) { setNewSectionName(''); setAddSectionError(null); }
        }}
        value={newSectionName}
        onChange={setNewSectionName}
        onClearError={() => setAddSectionError(null)}
        onSubmit={() => {
          const name = newSectionName.trim();
          if (fileBucket.some(t => t.ideas.some(i => i.sectionName.trim().toLowerCase() === name.toLowerCase()))) {
            setAddSectionError('A section with this name already exists');
            return;
          }
          setAddSectionError(null);
          addSectionSongMutation.mutate(name);
        }}
        isPending={addSectionSongMutation.isPending}
        error={addSectionError}
        hiddenSections={dashboardHiddenIdeas}
        onRestoreSection={(id) => restoreSectionSongMutation.mutate(id)}
        isRestoring={restoreSectionSongMutation.isPending}
      />

      {/* Songs quick-browser right-click Remove Track — Library only (MediaBucket is unconfirmed) */}
      <AlertDialog open={isRemoveTrackOpen} onOpenChange={open => { if (!open && !deleteTrackSongMutation.isPending) setIsRemoveTrackOpen(false); }}>
        <AlertDialogContent
          className="bg-[#0c0c0e] border-white/10"
          onOpenAutoFocus={(e) => { e.preventDefault(); removeTrackButtonRef.current?.focus(); }}
          onKeyDown={trapDialogTab}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>Remove Track?</AlertDialogTitle>
            <AlertDialogDescription>
              Remove track "{removeTrackTarget?.name}"? It will be hidden from this song, and any of its clips on the timeline will be removed. You can restore it from Add Track.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleteTrackSongMutation.isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              ref={removeTrackButtonRef}
              disabled={deleteTrackSongMutation.isPending}
              className="bg-red-600 hover:bg-red-700 text-white"
              onClick={(e) => { e.preventDefault(); confirmRemoveTrack(); }}
            >
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Songs quick-browser right-click Remove Section — Library only (MediaBucket is unconfirmed) */}
      <AlertDialog open={isRemoveSectionOpen} onOpenChange={open => { if (!open && !hideIdeaSongMutation.isPending) setIsRemoveSectionOpen(false); }}>
        <AlertDialogContent
          className="bg-[#0c0c0e] border-white/10"
          onOpenAutoFocus={(e) => { e.preventDefault(); removeSectionButtonRef.current?.focus(); }}
          onKeyDown={trapDialogTab}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>Remove Section?</AlertDialogTitle>
            <AlertDialogDescription>
              Remove section "{removeSectionTarget?.idea.sectionName}" from {removeSectionTarget?.trackName}? It will be hidden for this track only, and any of its clips on the timeline will be removed. You can restore it from Add Section.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={hideIdeaSongMutation.isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              ref={removeSectionButtonRef}
              disabled={hideIdeaSongMutation.isPending}
              className="bg-red-600 hover:bg-red-700 text-white"
              onClick={(e) => { e.preventDefault(); confirmRemoveSection(); }}
            >
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={!!songToDelete} onOpenChange={open => { if (!open) setSongToDelete(null); }}>
        <AlertDialogContent
          className="bg-[#0c0c0e] border-white/10 max-w-sm"
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            deleteSongButtonRef.current?.focus();
          }}
          onKeyDown={trapDialogTab}
        >
          <AlertDialogHeader>
            <AlertDialogTitle className="text-sm font-bold text-white">Delete "{songToDelete?.name}"?</AlertDialogTitle>
            <AlertDialogDescription className="text-xs text-muted-foreground">
              This will permanently delete the song and all its tracks, files, and tasks. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="border-white/10 hover:bg-white/5 text-xs">Cancel</AlertDialogCancel>
            <AlertDialogAction
              ref={deleteSongButtonRef}
              className="bg-red-600 hover:bg-red-700 text-white text-xs font-bold"
              onClick={() => songToDelete && deleteSong.mutate(songToDelete.id)}
            >
              {deleteSong.isPending ? 'Deleting…' : 'Delete'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Library right-click Delete Idea / Delete Song */}
      <AlertDialog open={isLibraryDeleteOpen} onOpenChange={setIsLibraryDeleteOpen}>
        <AlertDialogContent
          className="bg-[#0c0c0e] border-white/10 max-w-sm"
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            deleteLibraryItemButtonRef.current?.focus();
          }}
          onKeyDown={trapDialogTab}
        >
          {(() => {
            const item = libraryItemToDelete;
            const isIdea = item?.type === 'idea';
            const n = libraryDeleteIdeaFileCount;
            const tasks = item ? taskCountsBySong[item.id]?.total ?? 0 : 0;
            return (
              <>
                <AlertDialogHeader>
                  <AlertDialogTitle className="text-sm font-bold text-white">{isIdea ? 'Delete Idea' : 'Delete Song'}</AlertDialogTitle>
                  <AlertDialogDescription className="text-xs text-muted-foreground">
                    {isIdea
                      ? <>Delete '{item?.name}' and its {n ?? '…'} {n === 1 ? 'file' : 'files'}? This can't be undone.</>
                      : <>Delete '{item?.name}' and everything in it{tasks > 0 && <>, including {tasks} {tasks === 1 ? 'task' : 'tasks'}</>}? This can't be undone.</>}
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel className="border-white/10 hover:bg-white/5 text-xs">Cancel</AlertDialogCancel>
                  <AlertDialogAction
                    ref={deleteLibraryItemButtonRef}
                    className="bg-red-600 hover:bg-red-700 text-white text-xs font-bold"
                    onClick={confirmLibraryDelete}
                  >
                    {isIdea ? 'Delete Idea' : 'Delete Song'}
                  </AlertDialogAction>
                </AlertDialogFooter>
              </>
            );
          })()}
        </AlertDialogContent>
      </AlertDialog>

      {/* Add Album modal */}
      <Dialog open={isAddAlbumOpen} onOpenChange={open => { if (!open) { setIsAddAlbumOpen(false); setNewAlbumName(''); setAddAlbumError(null); } }}>
        <DialogContent className="bg-[#0c0c0e] border-primary/20 max-w-sm">
          <DialogHeader>
            <DialogTitle className="text-sm uppercase tracking-widest font-heading">New Album</DialogTitle>
          </DialogHeader>
          <div className="space-y-4 pt-2">
            <div className="space-y-2">
              <label className="text-[10px] uppercase font-bold text-muted-foreground">Album Name</label>
              <Input
                placeholder="e.g. Studio Sessions"
                value={newAlbumName}
                onChange={e => { setNewAlbumName(e.target.value); setAddAlbumError(null); }}
                onKeyDown={e => { if (e.key === 'Enter' && newAlbumName.trim()) handleCreateAlbum(); }}
                className="bg-black/40 border-white/10 text-xs h-9"
                autoFocus
              />
            </div>
            {addAlbumError && (
              <div className="flex items-center gap-2 text-[10px] text-red-400">
                <X size={12} /> {addAlbumError}
              </div>
            )}
            <div className="flex justify-end gap-2 pt-2">
              <Button variant="ghost" size="sm" onClick={() => setIsAddAlbumOpen(false)}>Cancel</Button>
              <Button
                size="sm"
                className="uppercase tracking-widest text-[10px] font-bold"
                onClick={handleCreateAlbum}
                disabled={!newAlbumName.trim() || createAlbumMutation.isPending}
              >
                {createAlbumMutation.isPending ? 'Creating…' : 'New Album'}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* Rename Album modal */}
      <Dialog open={isRenameAlbumOpen} onOpenChange={open => { if (!open) { setIsRenameAlbumOpen(false); setRenameAlbumName(''); setRenameAlbumError(null); } }}>
        <DialogContent className="bg-[#0c0c0e] border-primary/20 max-w-sm">
          <DialogHeader>
            <DialogTitle className="text-sm uppercase tracking-widest font-heading">Rename Album</DialogTitle>
          </DialogHeader>
          <div className="space-y-4 pt-2">
            <div className="space-y-2">
              <label className="text-[10px] uppercase font-bold text-muted-foreground">Album Name</label>
              <Input
                value={renameAlbumName}
                onChange={e => { setRenameAlbumName(e.target.value); setRenameAlbumError(null); }}
                onKeyDown={e => { if (e.key === 'Enter' && renameAlbumName.trim()) handleRenameAlbum(); }}
                className="bg-black/40 border-white/10 text-xs h-9"
                autoFocus
              />
            </div>
            {renameAlbumError && (
              <div className="flex items-center gap-2 text-[10px] text-red-400">
                <X size={12} /> {renameAlbumError}
              </div>
            )}
            <div className="flex justify-end gap-2 pt-2">
              <Button variant="ghost" size="sm" onClick={() => setIsRenameAlbumOpen(false)}>Cancel</Button>
              <Button
                size="sm"
                className="uppercase tracking-widest text-[10px] font-bold"
                onClick={handleRenameAlbum}
                disabled={!renameAlbumName.trim() || renameAlbumMutation.isPending}
              >
                {renameAlbumMutation.isPending ? 'Saving…' : 'Save'}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* Delete Album confirm */}
      <AlertDialog open={!!deleteAlbumId} onOpenChange={open => { if (!open) setDeleteAlbumId(null); }}>
        <AlertDialogContent
          className="bg-[#0c0c0e] border-white/10"
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            deleteAlbumButtonRef.current?.focus();
          }}
          onKeyDown={trapDialogTab}
        >
          <AlertDialogHeader>
            <AlertDialogTitle className="text-sm font-bold text-white">
              Delete "{albumList.find(a => a.id === deleteAlbumId)?.name}"?
            </AlertDialogTitle>
            <AlertDialogDescription className="text-xs text-muted-foreground">
              The album will be deleted. Songs themselves are not deleted.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="border-white/10 hover:bg-white/5 text-xs">Cancel</AlertDialogCancel>
            <AlertDialogAction
              ref={deleteAlbumButtonRef}
              className="bg-red-600 hover:bg-red-700 text-white text-xs font-bold"
              onClick={() => deleteAlbumId && deleteAlbumMutation.mutate(deleteAlbumId)}
            >
              {deleteAlbumMutation.isPending ? 'Deleting…' : 'Delete Album'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {looseFileInfo.infoWindow}
    </div>
    </LooseFileInfoProvider>
  );
}
