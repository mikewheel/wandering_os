import { mediaLabel, playableMedia, playerSource } from '../lib/media'
import type { Ev, Media } from '../types'

export interface MediaPlayerProps {
  media: Media
  /** The accessible name, from `mediaLabel`. */
  label: string
  /** A video's poster image. */
  poster?: string | null
  /** The id of the element that holds the transcript. */
  describedBy?: string
  /** False where many players share a page: nothing is fetched until play. */
  eager?: boolean
  /** The recording started playing. */
  onPlay?: () => void
  className?: string
}

/** A voice note or video in the browser's own player, which brings keyboard and screen-reader support. */
export function MediaPlayer({
  media,
  label,
  poster,
  describedBy,
  eager = true,
  onPlay,
  className = 'media-player',
}: MediaPlayerProps) {
  const { src, preload } = playerSource(media, { poster: Boolean(poster), eager })
  if (media.kind === 'audio') {
    return (
      <audio
        className={className}
        controls
        preload={preload}
        src={src}
        aria-label={label}
        aria-describedby={describedBy}
        onPlay={onPlay}
      />
    )
  }
  return (
    <video
      className={className}
      controls
      playsInline
      preload={preload}
      poster={poster ?? undefined}
      src={src}
      width={media.w}
      height={media.h}
      aria-label={label}
      aria-describedby={describedBy}
      onPlay={onPlay}
    />
  )
}

/** The transcript of a recording, as text under its player. */
export function Transcript({ id, text }: { id: string; text: string }) {
  return (
    <div className="transcript">
      <p className="transcript-label">Transcript</p>
      <blockquote id={id} className="transcript-text">
        {text}
      </blockquote>
    </div>
  )
}

/**
 * The card body of a voice note: its player, caption and transcript. A voice
 * note published without a playable file shows the waveform glyph instead of
 * the player.
 */
export function VoiceNoteBody({ e, onPlay }: { e: Ev; onPlay?: () => void }) {
  const media = playableMedia(e.type, e.media)
  const transcriptId = `transcript-${e.id}`
  return (
    <div className="card-audio">
      {media ? (
        <MediaPlayer
          key={e.id}
          media={media}
          label={mediaLabel(media.kind, e.text, e.t)}
          describedBy={e.transcript ? transcriptId : undefined}
          onPlay={onPlay}
        />
      ) : (
        <span className="audio-glyph" aria-hidden="true">
          ◉◡◠◡◠◡◉
        </span>
      )}
      <p className="audio-caption">{e.text}</p>
      {e.transcript && <Transcript id={transcriptId} text={e.transcript} />}
    </div>
  )
}

/**
 * The card body of a video: its player behind the poster, with the caption
 * under it. A video published without a playable file shows its poster as a
 * picture, or only its caption.
 */
export function VideoBody({ e, onPlay }: { e: Ev; onPlay?: () => void }) {
  const media = playableMedia(e.type, e.media)
  const transcriptId = `transcript-${e.id}`
  return (
    <>
      <figure className="card-video">
        {media ? (
          <MediaPlayer
            key={e.id}
            media={media}
            label={mediaLabel(media.kind, e.text, e.t)}
            poster={e.asset?.src}
            describedBy={e.transcript ? transcriptId : undefined}
            onPlay={onPlay}
          />
        ) : (
          e.asset && (
            <img
              key={e.id}
              src={e.asset.src}
              alt={e.text ?? 'Video from the trip'}
              width={e.asset.w}
              height={e.asset.h}
            />
          )
        )}
        {e.text && <figcaption>{e.text}</figcaption>}
      </figure>
      {e.transcript && <Transcript id={transcriptId} text={e.transcript} />}
    </>
  )
}
