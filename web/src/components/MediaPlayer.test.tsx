import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { Ev, Media } from '../types'
import { MediaPlayer, VideoBody, VoiceNoteBody } from './MediaPlayer'

const AUDIO: Media = { kind: 'audio', src: '/trips/t1/assets/e1.m4a', durationSec: 10.7 }
const VIDEO: Media = { kind: 'video', src: '/trips/t1/assets/e2.mp4', durationSec: 42, w: 1280, h: 720 }

const voiceNote = (over: Partial<Ev> = {}): Ev => ({
  id: 'e1',
  type: 'audio',
  t: '2026-07-08T00:52:13.859Z',
  text: 'Sound of rain',
  coords: [-71.06, 42.36],
  asset: null,
  replyTo: null,
  ...over,
})

describe('MediaPlayer', () => {
  it('plays a voice note in the browser controls, named for the note', () => {
    render(<MediaPlayer media={AUDIO} label="Voice note: Sound of rain" describedBy="transcript-e1" />)
    const player = screen.getByLabelText('Voice note: Sound of rain')
    expect(player.tagName).toBe('AUDIO')
    expect(player.hasAttribute('controls')).toBe(true)
    expect(player.getAttribute('preload')).toBe('metadata')
    expect(player.getAttribute('src')).toBe(AUDIO.src)
    expect(player.getAttribute('aria-describedby')).toBe('transcript-e1')
    expect(player.hasAttribute('autoplay')).toBe(false)
  })

  it('fetches nothing until play where many players share a page', () => {
    render(<MediaPlayer media={AUDIO} label="Voice note" eager={false} />)
    expect(screen.getByLabelText('Voice note').getAttribute('preload')).toBe('none')
  })

  it('plays a video inline at its own size, behind its poster', () => {
    render(<MediaPlayer media={VIDEO} label="Video: Ferry leaving" poster="/trips/t1/assets/e2.jpg" />)
    const player = screen.getByLabelText('Video: Ferry leaving')
    expect(player.tagName).toBe('VIDEO')
    expect(player.hasAttribute('controls')).toBe(true)
    expect(player.hasAttribute('playsinline')).toBe(true)
    expect(player.getAttribute('preload')).toBe('none')
    expect(player.getAttribute('poster')).toBe('/trips/t1/assets/e2.jpg')
    expect(player.getAttribute('src')).toBe(VIDEO.src)
    expect(player.getAttribute('width')).toBe('1280')
    expect(player.getAttribute('height')).toBe('720')
  })

  it('shows the first frame of a video without a poster', () => {
    render(<MediaPlayer media={VIDEO} label="Video: Ferry leaving" />)
    const player = screen.getByLabelText('Video: Ferry leaving')
    expect(player.hasAttribute('poster')).toBe(false)
    expect(player.getAttribute('preload')).toBe('metadata')
    expect(player.getAttribute('src')).toBe(`${VIDEO.src}#t=0.001`)
  })

  it('reports when playback starts', () => {
    const onPlay = vi.fn()
    render(<MediaPlayer media={AUDIO} label="Voice note" onPlay={onPlay} />)
    fireEvent.play(screen.getByLabelText('Voice note'))
    expect(onPlay).toHaveBeenCalledTimes(1)
  })
})

describe('VoiceNoteBody', () => {
  it('shows the player, the caption and the transcript, which describes the player', () => {
    render(<VoiceNoteBody e={voiceNote({ media: AUDIO, transcript: 'Rain on the roof, mostly.' })} />)
    const player = screen.getByLabelText('Voice note: Sound of rain')
    expect(player.tagName).toBe('AUDIO')
    expect(screen.getByText('Sound of rain').tagName).toBe('P')
    expect(screen.getByText('Transcript')).toBeTruthy()
    const transcript = screen.getByText('Rain on the roof, mostly.')
    expect(transcript.id).toBe('transcript-e1')
    expect(player.getAttribute('aria-describedby')).toBe('transcript-e1')
  })

  it('a voice note without a transcript describes the player with nothing', () => {
    render(<VoiceNoteBody e={voiceNote({ media: AUDIO })} />)
    expect(screen.getByLabelText('Voice note: Sound of rain').hasAttribute('aria-describedby')).toBe(false)
    expect(screen.queryByText('Transcript')).toBeNull()
  })

  it('renders a voice note published without a file as before players existed', () => {
    const { container } = render(<VoiceNoteBody e={voiceNote()} />)
    expect(container.innerHTML).toBe(
      '<div class="card-audio"><span class="audio-glyph" aria-hidden="true">◉◡◠◡◠◡◉</span>' +
        '<p class="audio-caption">Sound of rain</p></div>',
    )
  })

  it('shows the transcript of a voice note whose file did not publish', () => {
    render(<VoiceNoteBody e={voiceNote({ transcript: 'Rain on the roof, mostly.' })} />)
    expect(document.querySelector('audio')).toBeNull()
    expect(screen.getByText('Rain on the roof, mostly.')).toBeTruthy()
  })

  it('plays nothing when the file is a video', () => {
    render(<VoiceNoteBody e={voiceNote({ media: VIDEO })} />)
    expect(document.querySelector('audio, video')).toBeNull()
    expect(document.querySelector('.audio-glyph')).not.toBeNull()
  })

  it('passes the start of playback on', () => {
    const onPlay = vi.fn()
    render(<VoiceNoteBody e={voiceNote({ media: AUDIO })} onPlay={onPlay} />)
    fireEvent.play(screen.getByLabelText('Voice note: Sound of rain'))
    expect(onPlay).toHaveBeenCalledTimes(1)
  })
})

const POSTER = { src: '/trips/t1/assets/e2.jpg', thumb: '/trips/t1/assets/e2.thumb.jpg', w: 1280, h: 720 }

const video = (over: Partial<Ev> = {}): Ev => ({
  id: 'e2',
  type: 'video',
  t: '2026-07-08T01:10:00.000Z',
  text: 'Ferry leaving',
  coords: [-71.05, 42.36],
  asset: null,
  replyTo: null,
  ...over,
})

describe('VideoBody', () => {
  it('plays the video behind its poster, with the caption under it', () => {
    const { container } = render(<VideoBody e={video({ media: VIDEO, asset: POSTER })} />)
    const player = screen.getByLabelText('Video: Ferry leaving')
    expect(player.tagName).toBe('VIDEO')
    expect(player.getAttribute('poster')).toBe(POSTER.src)
    expect(player.getAttribute('preload')).toBe('none')
    expect(player.getAttribute('width')).toBe('1280')
    expect(player.getAttribute('height')).toBe('720')
    const figure = container.querySelector('figure.card-video')!
    expect(figure.contains(player)).toBe(true)
    expect(figure.querySelector('figcaption')!.textContent).toBe('Ferry leaving')
  })

  it('shows the first frame of a video published without a poster', () => {
    render(<VideoBody e={video({ media: VIDEO })} />)
    const player = screen.getByLabelText('Video: Ferry leaving')
    expect(player.hasAttribute('poster')).toBe(false)
    expect(player.getAttribute('src')).toBe(`${VIDEO.src}#t=0.001`)
  })

  it('shows a transcript under the video', () => {
    render(<VideoBody e={video({ media: VIDEO, transcript: 'Horn, then gulls.' })} />)
    expect(screen.getByText('Horn, then gulls.').id).toBe('transcript-e2')
    expect(screen.getByLabelText('Video: Ferry leaving').getAttribute('aria-describedby')).toBe('transcript-e2')
  })

  it('shows the poster as a picture when the video did not publish', () => {
    render(<VideoBody e={video({ asset: POSTER })} />)
    expect(document.querySelector('video')).toBeNull()
    const poster = screen.getByRole('img', { name: 'Ferry leaving' })
    expect(poster.getAttribute('src')).toBe(POSTER.src)
  })

  it('shows the caption alone when nothing else published', () => {
    const { container } = render(<VideoBody e={video({ media: AUDIO })} />)
    expect(container.querySelector('video, audio, img')).toBeNull()
    expect(screen.getByText('Ferry leaving')).toBeTruthy()
  })

  it('passes the start of playback on', () => {
    const onPlay = vi.fn()
    render(<VideoBody e={video({ media: VIDEO, asset: POSTER })} onPlay={onPlay} />)
    fireEvent.play(screen.getByLabelText('Video: Ferry leaving'))
    expect(onPlay).toHaveBeenCalledTimes(1)
  })
})
