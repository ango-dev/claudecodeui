import { useEffect, useState } from 'react';
import { FileIcon, XIcon } from 'lucide-react';

import AttachmentUploadRing from '@/modules/chat/composer/AttachmentUploadRing';
import { ImageLightbox } from '@/modules/chat/transcript/ChatMessageImages';
import type { AttachmentUploadState } from '@/shared/types';

type ComposerAttachmentProps = {
  file: File;
  onRemove: () => void;
  /** Where a send's upload of this file is; none while it is not being sent. */
  upload?: AttachmentUploadState;
  /** Sends the message again after its upload failed. */
  onRetryUpload?: () => void;
};

const formatFileSize = (size: number) => {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${Math.round(size / 1024)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
};

/**
 * Rendered by chat's ChatComposer for each pending attachment, showing its
 * thumbnail or file chip, its upload progress while a send uploads it, and
 * its remove control.
 */
const ComposerAttachment = ({ file, onRemove, upload, onRetryUpload }: ComposerAttachmentProps) => {
  const [preview, setPreview] = useState<string | undefined>(undefined);
  const [expanded, setExpanded] = useState(false);
  const isImage = file.type.startsWith('image/');

  useEffect(() => {
    if (!isImage) {
      setPreview(undefined);
      return;
    }
    const url = URL.createObjectURL(file);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [file, isImage]);

  return (
    <div className="motion-chip group relative max-w-full">
      {isImage ? (
        <AttachmentUploadRing upload={upload} fileName={file.name} variant="badge" onRetry={onRetryUpload}>
          <button
            type="button"
            onClick={() => preview && setExpanded(true)}
            aria-label={`Expand ${file.name}`}
            className="block overflow-hidden rounded-xl border border-border/50 shadow-sm focus:outline-none focus:ring-2 focus:ring-primary/60"
          >
            {preview
              ? <img src={preview} alt={file.name} className="h-20 w-20 cursor-zoom-in object-cover" />
              : <div className="h-20 w-20 animate-pulse bg-muted" />}
          </button>
        </AttachmentUploadRing>
      ) : (
        <div className="flex h-20 w-56 max-w-full items-center gap-3 rounded-xl border border-border/50 bg-background/80 px-3 shadow-sm">
          <AttachmentUploadRing
            upload={upload}
            fileName={file.name}
            variant="frame"
            onRetry={onRetryUpload}
            className="h-10 w-10 shrink-0"
          >
            <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-primary/10 text-primary">
              <FileIcon className="h-5 w-5" aria-hidden />
            </div>
          </AttachmentUploadRing>
          <div className="min-w-0">
            <p className="truncate text-sm font-medium text-foreground" title={file.name}>{file.name}</p>
            <p className="mt-0.5 text-xs text-muted-foreground">{formatFileSize(file.size)}</p>
          </div>
        </div>
      )}
      <button
        type="button"
        onClick={onRemove}
        // No backdrop blur on so small a button: the composer menus grow over
        // these chips, and each blur is a backdrop layer re-sampled per frame.
        className="absolute -right-1.5 -top-1.5 rounded-full border border-border/40 bg-background/90 p-1 text-foreground shadow-sm transition-opacity hover:bg-background focus:opacity-100 sm:opacity-0 sm:group-hover:opacity-100 touch:opacity-100"
        aria-label={`Remove ${file.name}`}
      >
        <XIcon className="h-3 w-3" aria-hidden />
      </button>
      {expanded && preview && (
        <ImageLightbox src={preview} alt={file.name} onClose={() => setExpanded(false)} />
      )}
    </div>
  );
};

export default ComposerAttachment;
