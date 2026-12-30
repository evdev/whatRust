//! Turn a 16-bit PCM WAV into an Ogg Opus voice note.
//!
//! WhatsApp rejects a push-to-talk recording unless the bytes are Ogg Opus
//! (`InvalidMediaCheckRepairFailedType`). The reply popup records whatever the
//! webview can produce, usually MP4 on macOS, and converts that to WAV before
//! it gets here. This module encodes the WAV and muxes a minimal Ogg stream.

use opus_rs::{Application, OpusDecoder, OpusEncoder};
use std::mem::MaybeUninit;

const RATE: u32 = 16_000;
const FRAME: usize = 320;
/// One 20 ms frame, counted in the 48 kHz units an Opus granule position uses.
const GRANULE_STEP: i64 = 960;
const MAX_PACKET: usize = 4_000;
const MAX_SECONDS: u64 = 6 * 60;
// Well beyond a six-minute preview even at Opus's 2.5 ms minimum frame size.
// This bounds memory when a small Ogg file contains many empty packets.
const MAX_OGG_PACKETS: usize = 500_000;

#[derive(Debug, PartialEq, Eq)]
pub enum VoiceError {
    NotPcm,
    Empty,
    Encode,
    TooLong,
}

impl VoiceError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::NotPcm => "not_pcm",
            Self::Empty => "empty",
            Self::Encode => "encode",
            Self::TooLong => "too_long",
        }
    }
}

pub fn ogg_opus_from_wav(wav: &[u8]) -> Result<Vec<u8>, VoiceError> {
    let (rate, channels, pcm) = wav_pcm(wav)?;
    let frame_bytes = channels * 2;
    if !pcm.len().is_multiple_of(frame_bytes) {
        return Err(VoiceError::NotPcm);
    }
    // Limit decoded duration before downmixing and resampling. A small WAV
    // with a very low sample rate could otherwise expand by many gigabytes.
    if (pcm.len() / frame_bytes) as u64 > u64::from(rate) * MAX_SECONDS {
        return Err(VoiceError::TooLong);
    }
    let mono = downmix(pcm, channels)?;
    let samples = resample(&mono, rate, RATE);
    if samples.is_empty() {
        return Err(VoiceError::Empty);
    }
    let mut encoder =
        OpusEncoder::new(RATE as i32, 1, Application::Voip).map_err(|_| VoiceError::Encode)?;
    encoder.bitrate_bps = 24_000;
    let mut packet = [0u8; MAX_PACKET];
    let mut out = Vec::new();
    let serial = 0x5752_5553;
    let mut seq = 0u32;
    write_page(&mut out, 0x02, 0, serial, seq, &opus_head())?;
    seq += 1;
    write_page(&mut out, 0x00, 0, serial, seq, &opus_tags())?;
    seq += 1;
    let mut granule = 0i64;
    let mut offset = 0usize;
    while offset < samples.len() {
        let mut frame = [0i16; FRAME];
        let n = (samples.len() - offset).min(FRAME);
        frame[..n].copy_from_slice(&samples[offset..offset + n]);
        offset += n;
        let len = encoder
            .encode_i16(&frame, FRAME, &mut packet)
            .map_err(|_| VoiceError::Encode)?;
        if len == 0 {
            return Err(VoiceError::Encode);
        }
        granule += GRANULE_STEP;
        let flags = if offset >= samples.len() { 0x04 } else { 0x00 };
        write_page(&mut out, flags, granule, serial, seq, &packet[..len])?;
        seq += 1;
    }
    Ok(out)
}

/// Decode an Ogg Opus voice note to 16 kHz mono WAV. The popup's webview plays
/// WAV; it does not play the Ogg Opus file WhatsApp stores.
pub fn wav_from_ogg(data: &[u8]) -> Result<Vec<u8>, VoiceError> {
    let packets = ogg_packets(data)?;
    let mut audio = Vec::new();
    let mut head = false;
    for packet in packets {
        if packet.starts_with(b"OpusHead") {
            head = true;
            continue;
        }
        if packet.starts_with(b"OpusTags") || packet.len() <= 1 {
            continue;
        }
        audio.push(packet);
    }
    if !head || audio.is_empty() {
        return Err(VoiceError::NotPcm);
    }
    let mut slot = Box::new(MaybeUninit::<OpusDecoder>::uninit());
    let decoder =
        OpusDecoder::init(slot.as_mut(), RATE as i32, 1).map_err(|_| VoiceError::Encode)?;
    let mut pcm = vec![0f32; 2_880];
    let mut samples = Vec::new();
    for packet in &audio {
        // A comment or padding packet in the middle of a note is not fatal.
        let Ok(n) = decoder.decode(packet, pcm.len(), &mut pcm) else {
            continue;
        };
        let n = n.min(pcm.len());
        if samples.len().saturating_add(n) > RATE as usize * MAX_SECONDS as usize {
            return Err(VoiceError::TooLong);
        }
        for sample in &pcm[..n] {
            let clipped = sample.clamp(-1.0, 1.0);
            samples.push((clipped * i16::MAX as f32) as i16);
        }
    }
    if samples.is_empty() {
        return Err(VoiceError::Empty);
    }
    Ok(pcm_wav(&samples, RATE, 1))
}

fn ogg_packets(data: &[u8]) -> Result<Vec<Vec<u8>>, VoiceError> {
    let mut packets = Vec::new();
    let mut partial = Vec::new();
    let mut i = 0usize;
    while i + 27 <= data.len() {
        if &data[i..i + 4] != b"OggS" {
            return Err(VoiceError::NotPcm);
        }
        let segs = data[i + 26] as usize;
        let table_end = i + 27 + segs;
        if table_end > data.len() {
            return Err(VoiceError::NotPcm);
        }
        let table = &data[i + 27..table_end];
        let payload: usize = table.iter().map(|n| *n as usize).sum();
        let end = table_end + payload;
        if end > data.len() {
            return Err(VoiceError::NotPcm);
        }
        let mut offset = table_end;
        for &lace in table {
            let n = lace as usize;
            partial.extend_from_slice(&data[offset..offset + n]);
            offset += n;
            if lace < 255 {
                if packets.len() >= MAX_OGG_PACKETS {
                    return Err(VoiceError::TooLong);
                }
                packets.push(std::mem::take(&mut partial));
            }
        }
        i = end;
    }
    // A packet that ran off the last page is truncated. A few trailing bytes
    // after a finished page show up on some voice notes and are not audio.
    if !partial.is_empty() {
        return Err(VoiceError::NotPcm);
    }
    if i < data.len() && data[i..].starts_with(b"OggS") {
        return Err(VoiceError::NotPcm);
    }
    Ok(packets)
}

/// WhatsApp packs several Opus frames into one packet, and a silent moment is a
/// frame of length zero. Apple's decoder, which FluidVoice uses, stops on that
/// packet (`OSStatus -39`) and refuses the whole note. Other notes end with
/// an empty Ogg page that makes Apple's reader report zero samples. Repair
/// these cases before handing the note to the local transcription service.
pub(crate) fn repair_opus(data: &[u8]) -> Option<Vec<u8>> {
    if !data.starts_with(b"OggS") {
        return None;
    }
    let packets = ogg_packets(data).ok()?;
    let head = packets
        .iter()
        .find(|packet| packet.starts_with(b"OpusHead"))?;
    let tags = packets
        .iter()
        .find(|packet| packet.starts_with(b"OpusTags"))?;
    let mut frames = Vec::new();
    let mut repair = false;
    for packet in &packets {
        if packet.starts_with(b"OpusHead") || packet.starts_with(b"OpusTags") {
            continue;
        }
        match split_opus_packet(packet) {
            Ok(split) => {
                if split.iter().any(|frame| frame.data.is_empty()) {
                    repair = true;
                }
                frames.extend(split.into_iter().filter(|frame| !frame.data.is_empty()));
            }
            Err(()) => repair = true,
        }
    }
    if frames.is_empty() {
        return None;
    }
    if repair {
        return remux_opus(head, tags, &frames).ok();
    }
    repair_empty_end_page(data)
}

/// How far back from a piece's limit a quieter place to cut is looked for.
const CUT_WINDOW_SECONDS: usize = 15;

/// Cut a recording into pieces of at most `max_seconds`, for services that
/// refuse longer ones. Ogg Opus keeps its original packets, so nothing is
/// encoded again. A format this cannot cut comes back whole.
pub(crate) fn split_recording(data: Vec<u8>, max_seconds: usize) -> Vec<Vec<u8>> {
    let pieces = if data.starts_with(b"OggS") {
        split_ogg(&data, max_seconds)
    } else if data.starts_with(b"RIFF") {
        split_wav(&data, max_seconds)
    } else {
        None
    };
    pieces.unwrap_or_else(|| vec![data])
}

fn split_ogg(data: &[u8], max_seconds: usize) -> Option<Vec<Vec<u8>>> {
    const SAMPLES: usize = 48_000;
    let whole = || repair_opus(data).map(|repaired| vec![repaired]);
    let packets = ogg_packets(data).ok()?;
    let head = packets
        .iter()
        .find(|packet| packet.starts_with(b"OpusHead"))?;
    let tags = packets
        .iter()
        .find(|packet| packet.starts_with(b"OpusTags"))?;
    let mut frames = Vec::new();
    for packet in &packets {
        if packet.starts_with(b"OpusHead") || packet.starts_with(b"OpusTags") {
            continue;
        }
        let Ok(split) = split_opus_packet(packet) else {
            continue;
        };
        frames.extend(split.into_iter().filter(|frame| !frame.data.is_empty()));
    }
    let lengths: Vec<usize> = frames.iter().map(|frame| frame.samples as usize).collect();
    // Opus spends fewer bytes on a pause than on speech.
    let loudness: Vec<u64> = frames.iter().map(|frame| frame.data.len() as u64).collect();
    let cuts = quiet_cuts(&lengths, &loudness, SAMPLES, max_seconds);
    if cuts.len() < 2 {
        return whole();
    }
    cuts.into_iter()
        .map(|range| remux_opus(head, tags, &frames[range]).ok())
        .collect()
}

fn split_wav(data: &[u8], max_seconds: usize) -> Option<Vec<Vec<u8>>> {
    let (rate, channels, pcm) = wav_pcm(data).ok()?;
    let samples = downmix(pcm.get(..pcm.len() - pcm.len() % (channels * 2))?, channels).ok()?;
    let step = (rate as usize / 50).max(1);
    let windows: Vec<&[i16]> = samples.chunks(step).collect();
    let lengths: Vec<usize> = windows.iter().map(|window| window.len()).collect();
    let loudness: Vec<u64> = windows
        .iter()
        .map(|window| window.iter().map(|s| u64::from(s.unsigned_abs())).sum())
        .collect();
    let cuts = quiet_cuts(&lengths, &loudness, rate as usize, max_seconds);
    if cuts.len() < 2 {
        return None;
    }
    Some(
        cuts.into_iter()
            .map(|range| {
                let end = (range.end * step).min(samples.len());
                pcm_wav(&samples[range.start * step..end], rate, 1)
            })
            .collect(),
    )
}

/// Ranges of `lengths` that each last at most `max_seconds`, ending at the
/// quietest entry near that limit.
fn quiet_cuts(
    lengths: &[usize],
    loudness: &[u64],
    rate: usize,
    max_seconds: usize,
) -> Vec<std::ops::Range<usize>> {
    let limit = max_seconds * rate;
    let window = limit.saturating_sub(CUT_WINDOW_SECONDS * rate);
    let mut remaining: usize = lengths.iter().sum();
    let mut ranges = Vec::new();
    let mut start = 0;
    while remaining > limit {
        let mut used = 0;
        let mut best: Option<(u64, usize, usize)> = None;
        for index in start..lengths.len() {
            if used + lengths[index] > limit {
                break;
            }
            used += lengths[index];
            if used >= window && best.is_none_or(|(quietest, _, _)| loudness[index] <= quietest) {
                best = Some((loudness[index], index + 1, used));
            }
        }
        let Some((_, end, used)) = best else {
            break;
        };
        ranges.push(start..end);
        remaining -= used;
        start = end;
    }
    if start < lengths.len() {
        ranges.push(start..lengths.len());
    }
    ranges
}

/// Move the end marker from a standalone empty page to the last audio page.
/// Keep every original packet and the audio page's granule position.
fn repair_empty_end_page(data: &[u8]) -> Option<Vec<u8>> {
    let trailer = data.len().checked_sub(27)?;
    let end_page = &data[trailer..];
    if &end_page[..6] != b"OggS\0\x04" || end_page[6..14] != [0xff; 8] || end_page[26] != 0 {
        return None;
    }

    let mut offset = 0;
    let last_page = loop {
        let header = data.get(offset..offset + 27)?;
        if &header[..5] != b"OggS\0" {
            return None;
        }
        let table_end = offset + 27 + usize::from(header[26]);
        let lacing = data.get(offset + 27..table_end)?;
        let page_end = table_end + lacing.iter().map(|&n| usize::from(n)).sum::<usize>();
        if page_end >= trailer {
            if page_end != trailer || *lacing.last()? == 255 || table_end == page_end {
                return None;
            }
            break offset;
        }
        offset = page_end;
    };

    let audio_page = &data[last_page..trailer];
    let granule = i64::from_le_bytes(audio_page[6..14].try_into().ok()?);
    let sequence = u32::from_le_bytes(audio_page[18..22].try_into().ok()?);
    if audio_page[5] & 0x06 != 0
        || granule <= 0
        || audio_page[14..18] != end_page[14..18]
        || sequence.wrapping_add(1).to_le_bytes() != end_page[18..22]
    {
        return None;
    }

    let mut repaired = data[..trailer].to_vec();
    let page = &mut repaired[last_page..];
    page[5] |= 0x04;
    page[22..26].fill(0);
    let crc = ogg_crc(page);
    page[22..26].copy_from_slice(&crc.to_le_bytes());
    Some(repaired)
}

struct OpusFrame {
    toc: u8,
    data: Vec<u8>,
    samples: i64,
}

fn frame_samples(toc: u8) -> i64 {
    let config = usize::from(toc >> 3);
    const SILK: [i64; 4] = [480, 960, 1920, 2880];
    const SHORT: [i64; 2] = [480, 960];
    const CELT: [i64; 4] = [120, 240, 480, 960];
    match config {
        0..=11 => SILK[config % 4],
        12..=15 => SHORT[config % 2],
        _ => CELT[config % 4],
    }
}

fn split_opus_packet(packet: &[u8]) -> Result<Vec<OpusFrame>, ()> {
    let toc = *packet.first().ok_or(())?;
    let samples = frame_samples(toc);
    let plain = toc & 0xFC;
    let code = toc & 0x03;
    let frame = |data: &[u8]| OpusFrame {
        toc: plain,
        data: data.to_vec(),
        samples,
    };
    if code == 0 {
        return Ok(vec![frame(&packet[1..])]);
    }
    if code == 1 {
        let body = &packet[1..];
        if body.len() < 2 || !body.len().is_multiple_of(2) {
            return Err(());
        }
        let half = body.len() / 2;
        return Ok(vec![frame(&body[..half]), frame(&body[half..])]);
    }
    if code == 2 {
        let (size, pos) = parse_frame_size(packet, 1)?;
        let end = pos.checked_add(size).ok_or(())?;
        if end > packet.len() {
            return Err(());
        }
        return Ok(vec![frame(&packet[pos..end]), frame(&packet[end..])]);
    }
    let flags = *packet.get(1).ok_or(())?;
    let count = usize::from(flags & 0x3F);
    if count == 0 {
        return Err(());
    }
    let mut pos = 2usize;
    let mut padding = 0usize;
    if flags & 0x40 != 0 {
        loop {
            let byte = *packet.get(pos).ok_or(())?;
            pos += 1;
            if byte == 255 {
                padding += 254;
            } else {
                padding += usize::from(byte);
                break;
            }
        }
    }
    let end = packet.len().checked_sub(padding).ok_or(())?;
    if end < pos {
        return Err(());
    }
    let mut sizes = Vec::new();
    if flags & 0x80 != 0 {
        for _ in 0..count - 1 {
            let (size, next) = parse_frame_size(&packet[..end], pos)?;
            sizes.push(size);
            pos = next;
        }
    }
    let body = &packet[pos..end];
    if flags & 0x80 != 0 {
        let used: usize = sizes.iter().sum();
        if used > body.len() {
            return Err(());
        }
        let mut frames = Vec::with_capacity(count);
        let mut offset = 0usize;
        for size in sizes {
            frames.push(frame(&body[offset..offset + size]));
            offset += size;
        }
        frames.push(frame(&body[offset..]));
        return Ok(frames);
    }
    if !body.len().is_multiple_of(count) {
        return Err(());
    }
    let each = body.len() / count;
    Ok((0..count)
        .map(|index| frame(&body[index * each..(index + 1) * each]))
        .collect())
}

/// A frame shorter than 252 bytes uses one length byte. A longer frame uses
/// two: `first + 4 * second`.
fn parse_frame_size(data: &[u8], pos: usize) -> Result<(usize, usize), ()> {
    let first = usize::from(*data.get(pos).ok_or(())?);
    if first < 252 {
        return Ok((first, pos + 1));
    }
    let second = usize::from(*data.get(pos + 1).ok_or(())?);
    Ok((first + 4 * second, pos + 2))
}

fn remux_opus(head: &[u8], tags: &[u8], frames: &[OpusFrame]) -> Result<Vec<u8>, VoiceError> {
    let packets: Vec<Vec<u8>> = frames
        .iter()
        .map(|frame| {
            let mut packet = Vec::with_capacity(1 + frame.data.len());
            packet.push(frame.toc);
            packet.extend_from_slice(&frame.data);
            packet
        })
        .collect();
    let mut out = Vec::new();
    let serial = 0x5752_5553u32;
    let mut sequence = 0u32;
    write_packets(&mut out, 0x02, 0, serial, sequence, &[head])?;
    sequence += 1;
    write_packets(&mut out, 0x00, 0, serial, sequence, &[tags])?;
    sequence += 1;
    let mut granule = if head.len() >= 12 {
        i64::from(u16::from_le_bytes([head[10], head[11]]))
    } else {
        0
    };
    let mut index = 0usize;
    while index < packets.len() {
        let mut lacing = 0usize;
        let mut end = index;
        let mut page_granule = granule;
        while end < packets.len() {
            let needed = lacing_segments(&packets[end]);
            if end > index && (lacing + needed > 255 || end - index >= 48) {
                break;
            }
            if needed > 255 {
                return Err(VoiceError::Encode);
            }
            lacing += needed;
            page_granule += frames[end].samples;
            end += 1;
        }
        if end == index {
            return Err(VoiceError::Encode);
        }
        let flags = if end == packets.len() { 0x04 } else { 0x00 };
        let page: Vec<&[u8]> = packets[index..end].iter().map(Vec::as_slice).collect();
        write_packets(&mut out, flags, page_granule, serial, sequence, &page)?;
        sequence += 1;
        granule = page_granule;
        index = end;
    }
    Ok(out)
}

fn lacing_segments(packet: &[u8]) -> usize {
    // An exact multiple of 255 still needs a zero-length terminating lace.
    packet.len() / 255 + 1
}

fn write_packets(
    out: &mut Vec<u8>,
    header_type: u8,
    granule: i64,
    serial: u32,
    sequence: u32,
    packets: &[&[u8]],
) -> Result<(), VoiceError> {
    if packets.is_empty() {
        return Err(VoiceError::Encode);
    }
    let mut lacing = Vec::new();
    for packet in packets {
        let mut rest = packet.len();
        if rest == 0 {
            lacing.push(0);
        } else {
            while rest >= 255 {
                lacing.push(255);
                rest -= 255;
            }
            lacing.push(rest as u8);
        }
    }
    if lacing.len() > 255 {
        return Err(VoiceError::Encode);
    }
    let start = out.len();
    out.extend_from_slice(b"OggS");
    out.push(0);
    out.push(header_type);
    out.extend_from_slice(&granule.to_le_bytes());
    out.extend_from_slice(&serial.to_le_bytes());
    out.extend_from_slice(&sequence.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    out.push(lacing.len() as u8);
    out.extend_from_slice(&lacing);
    for packet in packets {
        out.extend_from_slice(packet);
    }
    let crc = ogg_crc(&out[start..]);
    out[start + 22..start + 26].copy_from_slice(&crc.to_le_bytes());
    Ok(())
}

/// 16-bit little-endian PCM in a plain RIFF WAVE container.
pub(crate) fn pcm_wav(samples: &[i16], rate: u32, channels: u16) -> Vec<u8> {
    let channels = channels.max(1);
    let data_bytes = samples.len() * 2;
    let mut out = Vec::with_capacity(44 + data_bytes);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + data_bytes as u32).to_le_bytes());
    out.extend_from_slice(b"WAVE");
    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&channels.to_le_bytes());
    out.extend_from_slice(&rate.to_le_bytes());
    out.extend_from_slice(&(rate * u32::from(channels) * 2).to_le_bytes());
    out.extend_from_slice(&(channels * 2).to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&(data_bytes as u32).to_le_bytes());
    for sample in samples {
        out.extend_from_slice(&sample.to_le_bytes());
    }
    out
}

fn wav_pcm(data: &[u8]) -> Result<(u32, usize, &[u8]), VoiceError> {
    if data.len() < 44 || &data[0..4] != b"RIFF" || &data[8..12] != b"WAVE" {
        return Err(VoiceError::NotPcm);
    }
    let mut offset = 12usize;
    let mut rate = 0u32;
    let mut channels = 0usize;
    let mut bits = 0u16;
    let mut format = 0u16;
    let mut pcm: Option<&[u8]> = None;
    while offset + 8 <= data.len() {
        let id = [
            data[offset],
            data[offset + 1],
            data[offset + 2],
            data[offset + 3],
        ];
        let size = u32::from_le_bytes(data[offset + 4..offset + 8].try_into().unwrap()) as usize;
        let start = offset + 8;
        if start > data.len() {
            break;
        }
        let end = start.saturating_add(size).min(data.len());
        if &id == b"fmt " && end - start >= 16 {
            format = u16::from_le_bytes([data[start], data[start + 1]]);
            channels = u16::from_le_bytes([data[start + 2], data[start + 3]]) as usize;
            rate = u32::from_le_bytes(data[start + 4..start + 8].try_into().unwrap());
            bits = u16::from_le_bytes([data[start + 14], data[start + 15]]);
        } else if &id == b"data" && pcm.is_none() {
            pcm = Some(&data[start..end]);
        }
        let padded = end + (size & 1);
        offset = padded.min(data.len());
        if end == data.len() {
            break;
        }
    }
    if format != 1 || bits != 16 || rate == 0 || channels == 0 {
        return Err(VoiceError::NotPcm);
    }
    let pcm = pcm.ok_or(VoiceError::NotPcm)?;
    Ok((rate, channels, pcm))
}

fn downmix(pcm: &[u8], channels: usize) -> Result<Vec<i16>, VoiceError> {
    if channels == 0 || !pcm.len().is_multiple_of(channels * 2) {
        return Err(VoiceError::NotPcm);
    }
    let frames = pcm.len() / (channels * 2);
    let mut out = Vec::with_capacity(frames);
    for frame in 0..frames {
        let mut sum = 0i32;
        for channel in 0..channels {
            let at = (frame * channels + channel) * 2;
            sum += i16::from_le_bytes([pcm[at], pcm[at + 1]]) as i32;
        }
        out.push((sum / channels as i32) as i16);
    }
    Ok(out)
}

fn resample(input: &[i16], from: u32, to: u32) -> Vec<i16> {
    if from == to || input.is_empty() {
        return input.to_vec();
    }
    let out_len = (input.len() as u64).saturating_mul(u64::from(to)) / u64::from(from);
    if out_len == 0 {
        return Vec::new();
    }
    let last = input.len() - 1;
    let mut out = Vec::with_capacity(out_len as usize);
    for i in 0..out_len {
        let pos = i as f64 * f64::from(from) / f64::from(to);
        let idx = (pos.floor() as usize).min(last);
        let frac = pos - idx as f64;
        let a = f64::from(input[idx]);
        let b = f64::from(input[(idx + 1).min(last)]);
        let sample = (a + (b - a) * frac).round().clamp(-32768.0, 32767.0);
        out.push(sample as i16);
    }
    out
}

fn opus_head() -> [u8; 19] {
    let mut head = [0u8; 19];
    head[0..8].copy_from_slice(b"OpusHead");
    head[8] = 1;
    head[9] = 1;
    head[12..16].copy_from_slice(&RATE.to_le_bytes());
    head
}

fn opus_tags() -> Vec<u8> {
    let vendor = b"whatRust";
    let mut tags = Vec::with_capacity(16 + vendor.len());
    tags.extend_from_slice(b"OpusTags");
    tags.extend_from_slice(&(vendor.len() as u32).to_le_bytes());
    tags.extend_from_slice(vendor);
    tags.extend_from_slice(&0u32.to_le_bytes());
    tags
}

fn write_page(
    out: &mut Vec<u8>,
    header_type: u8,
    granule: i64,
    serial: u32,
    sequence: u32,
    packet: &[u8],
) -> Result<(), VoiceError> {
    write_packets(out, header_type, granule, serial, sequence, &[packet])
}

const fn crc_table() -> [u32; 256] {
    let mut table = [0u32; 256];
    let mut i = 0;
    while i < 256 {
        let mut r = (i as u32) << 24;
        let mut bit = 0;
        while bit < 8 {
            if r & 0x8000_0000 != 0 {
                r = (r << 1) ^ 0x04c1_1db7;
            } else {
                r <<= 1;
            }
            bit += 1;
        }
        table[i] = r;
        i += 1;
    }
    table
}

fn ogg_crc(data: &[u8]) -> u32 {
    const TABLE: [u32; 256] = crc_table();
    let mut crc = 0u32;
    for &byte in data {
        let index = ((crc >> 24) ^ u32::from(byte)) as usize;
        crc = (crc << 8) ^ TABLE[index];
    }
    crc
}

#[cfg(test)]
mod tests {
    use super::*;
    use opus_rs::OpusDecoder;

    #[test]
    fn the_ogg_crc_table_matches_libogg() {
        const TABLE: [u32; 256] = crc_table();
        assert_eq!(TABLE[0], 0);
        assert_eq!(TABLE[1], 0x04c1_1db7);
        assert_eq!(TABLE[2], 0x0982_3b6e);
        assert_eq!(TABLE[3], 0x0d43_26d9);
    }

    #[test]
    fn a_tone_becomes_ogg_opus_that_decodes() {
        let mut samples = Vec::new();
        for i in 0..3200 {
            let t = i as f32 / RATE as f32;
            let tone = (t * 440.0 * std::f32::consts::TAU).sin();
            samples.push((tone * 8000.0) as i16);
        }
        let ogg = ogg_opus_from_wav(&pcm_wav(&samples, RATE, 1)).unwrap();
        assert!(ogg.starts_with(b"OggS"));
        assert!(ogg.windows(8).any(|window| window == b"OpusHead"));
        assert_pages_crc(&ogg);
        let mut decoder = OpusDecoder::new(RATE as i32, 1).unwrap();
        let mut pcm = vec![0f32; FRAME];
        let mut energy = 0f32;
        for packet in audio_packets(&ogg) {
            let n = decoder.decode(&packet, FRAME, &mut pcm).unwrap();
            energy += pcm[..n].iter().map(|sample| sample * sample).sum::<f32>();
        }
        assert!(energy > 0.01, "decoded energy {energy}");
        let wav = wav_from_ogg(&ogg).unwrap();
        assert!(wav.starts_with(b"RIFF"));
        assert!(wav.len() > 44);
        let mut padded = ogg.clone();
        padded.extend_from_slice(&[0, 0, 0, 0]);
        assert!(wav_from_ogg(&padded).unwrap().starts_with(b"RIFF"));
        assert_eq!(
            wav_from_ogg(&ogg[..ogg.len() - 1]).unwrap_err(),
            VoiceError::NotPcm
        );
    }

    #[test]
    fn stereo_at_another_rate_still_encodes() {
        let wav = pcm_wav(&[0, 1000, -1000, 500, 0, -500], 8_000, 2);
        let ogg = ogg_opus_from_wav(&wav).unwrap();
        assert!(ogg.windows(8).any(|window| window == b"OpusHead"));
    }

    #[test]
    fn rejects_excessive_duration_before_resampling() {
        let unusual_but_short = pcm_wav(&[0], 1, 1);
        assert!(ogg_opus_from_wav(&unusual_but_short).is_ok());
        let too_long = pcm_wav(&vec![0; MAX_SECONDS as usize + 1], 1, 1);
        assert_eq!(ogg_opus_from_wav(&too_long), Err(VoiceError::TooLong));
    }

    #[test]
    fn an_ogg_with_excessive_empty_packets_is_rejected() {
        let mut page = Vec::new();
        let empty = [0u8; 0];
        write_packets(&mut page, 0, 0, 1, 1, &vec![&empty[..]; 255]).unwrap();
        let pages = MAX_OGG_PACKETS / 255 + 1;
        let input = page.repeat(pages);
        assert!(matches!(ogg_packets(&input), Err(VoiceError::TooLong)));
    }

    #[test]
    fn a_file_that_is_not_wav_is_refused() {
        assert_eq!(
            ogg_opus_from_wav(b"not a wav").unwrap_err(),
            VoiceError::NotPcm
        );
    }

    fn assert_pages_crc(data: &[u8]) {
        let mut i = 0usize;
        while i + 27 <= data.len() {
            assert_eq!(&data[i..i + 4], b"OggS");
            let segs = data[i + 26] as usize;
            let table = &data[i + 27..i + 27 + segs];
            let payload: usize = table.iter().map(|n| *n as usize).sum();
            let end = i + 27 + segs + payload;
            let mut page = data[i..end].to_vec();
            page[22..26].fill(0);
            let crc = u32::from_le_bytes(data[i + 22..i + 26].try_into().unwrap());
            assert_eq!(ogg_crc(&page), crc);
            i = end;
        }
        assert_eq!(i, data.len());
    }

    fn tone_ogg() -> Vec<u8> {
        let mut samples = Vec::new();
        for i in 0..3200 {
            let t = i as f32 / RATE as f32;
            let tone = (t * 440.0 * std::f32::consts::TAU).sin();
            samples.push((tone * 8000.0) as i16);
        }
        ogg_opus_from_wav(&pcm_wav(&samples, RATE, 1)).unwrap()
    }

    fn one_frame(ogg: &[u8]) -> Vec<u8> {
        ogg_packets(ogg)
            .unwrap()
            .into_iter()
            .find(|packet| !packet.starts_with(b"Opus"))
            .unwrap()
    }

    fn wrap_packets(ogg: &[u8], audio: &[&[u8]]) -> Vec<u8> {
        let packets = ogg_packets(ogg).unwrap();
        let head = packets
            .iter()
            .find(|packet| packet.starts_with(b"OpusHead"))
            .unwrap();
        let tags = packets
            .iter()
            .find(|packet| packet.starts_with(b"OpusTags"))
            .unwrap();
        let mut out = Vec::new();
        write_page(&mut out, 0x02, 0, 1, 0, head).unwrap();
        write_page(&mut out, 0x00, 0, 1, 1, tags).unwrap();
        for (index, packet) in audio.iter().enumerate() {
            let flags = if index + 1 == audio.len() { 0x04 } else { 0x00 };
            write_page(&mut out, flags, 0, 1, 2 + index as u32, packet).unwrap();
        }
        out
    }

    #[test]
    fn a_normal_note_and_a_packed_note_without_silence_are_left_alone() {
        let ogg = tone_ogg();
        assert!(repair_opus(&ogg).is_none());
        let frame_packet = one_frame(&ogg);
        assert!(frame_packet.len() > 1 && frame_packet.len() < 252);
        assert_eq!(frame_packet[0] & 0x03, 0);
        let frame = &frame_packet[1..];
        let mut packed = vec![frame_packet[0] | 0x03, 0x80 | 2, frame.len() as u8];
        packed.extend_from_slice(frame);
        packed.extend_from_slice(frame);
        assert!(repair_opus(&wrap_packets(&ogg, &[&packed])).is_none());
        let mut cbr = vec![frame_packet[0] | 0x03, 2];
        cbr.extend_from_slice(frame);
        cbr.extend_from_slice(frame);
        assert!(repair_opus(&wrap_packets(&ogg, &[&cbr])).is_none());
    }

    #[test]
    fn an_empty_end_page_is_removed_without_changing_the_audio() {
        let original = tone_ogg();
        let mut note = original.clone();
        let mut offset = 0;
        while note[offset + 5] & 0x04 == 0 {
            let table_end = offset + 27 + usize::from(note[offset + 26]);
            offset = table_end
                + note[offset + 27..table_end]
                    .iter()
                    .map(|&n| usize::from(n))
                    .sum::<usize>();
        }
        let page = &mut note[offset..];
        page[5] = 0;
        page[22..26].fill(0);
        let crc = ogg_crc(page);
        page[22..26].copy_from_slice(&crc.to_le_bytes());
        let serial = u32::from_le_bytes(page[14..18].try_into().unwrap());
        let sequence = u32::from_le_bytes(page[18..22].try_into().unwrap());
        let mut end_page = [0u8; 27];
        end_page[..6].copy_from_slice(b"OggS\0\x04");
        end_page[6..14].copy_from_slice(&(-1i64).to_le_bytes());
        end_page[14..18].copy_from_slice(&serial.to_le_bytes());
        end_page[18..22].copy_from_slice(&(sequence + 1).to_le_bytes());
        let crc = ogg_crc(&end_page);
        end_page[22..26].copy_from_slice(&crc.to_le_bytes());
        note.extend_from_slice(&end_page);

        assert_eq!(repair_opus(&note).unwrap(), original);
    }

    #[test]
    fn a_two_byte_frame_length_is_not_treated_as_silence() {
        let ogg = tone_ogg();
        let frame_packet = one_frame(&ogg);
        let frame = &frame_packet[1..];
        let mut packed = vec![frame_packet[0] | 0x03, 0x80 | 2, 252, 0];
        packed.extend(std::iter::repeat_n(0x11, 252));
        packed.extend_from_slice(frame);
        // 252 followed by 0 means 252 bytes, so neither frame is empty.
        assert!(repair_opus(&wrap_packets(&ogg, &[&packed])).is_none());
    }

    #[test]
    fn padded_vbr_packets_keep_their_frame_boundaries() {
        let ogg = tone_ogg();
        let frame_packet = one_frame(&ogg);
        let frame = &frame_packet[1..];
        assert!(frame.len() < 252);
        let mut packed = vec![frame_packet[0] | 0x03, 0xc0 | 2, 3, frame.len() as u8];
        packed.extend_from_slice(frame);
        packed.extend_from_slice(frame);
        packed.extend_from_slice(&[11, 22, 33]);
        assert!(repair_opus(&wrap_packets(&ogg, &[&packed])).is_none());

        let mut with_silence = vec![frame_packet[0] | 0x03, 0xc0 | 3, 3, 0, frame.len() as u8];
        with_silence.extend_from_slice(frame);
        with_silence.extend_from_slice(frame);
        with_silence.extend_from_slice(&[11, 22, 33]);
        let repaired = repair_opus(&wrap_packets(&ogg, &[&with_silence])).unwrap();
        let audio: Vec<_> = ogg_packets(&repaired)
            .unwrap()
            .into_iter()
            .filter(|packet| !packet.starts_with(b"Opus"))
            .collect();
        assert_eq!(audio, vec![frame_packet.clone(), frame_packet]);
        assert!(wav_from_ogg(&repaired).unwrap().len() > 44);
    }

    #[test]
    fn remux_splits_pages_when_packets_end_on_lacing_boundaries() {
        let frames: Vec<_> = (0..48)
            .map(|_| OpusFrame {
                toc: 0xf8,
                data: vec![0x42; 1274],
                samples: 960,
            })
            .collect();
        let repaired = remux_opus(&opus_head(), &opus_tags(), &frames).unwrap();
        assert_pages_crc(&repaired);
        let packets = ogg_packets(&repaired).unwrap();
        assert_eq!(packets.len(), frames.len() + 2);
        assert!(packets[2..].iter().all(|packet| packet.len() == 1275));
    }

    #[test]
    fn a_silent_frame_packed_into_a_voice_note_is_removed_and_the_speech_decodes() {
        let ogg = tone_ogg();
        let frame_packet = one_frame(&ogg);
        let frame = &frame_packet[1..];
        let mut packed = vec![frame_packet[0] | 0x03, 0x80 | 3, 0, frame.len() as u8];
        packed.extend_from_slice(frame);
        packed.extend_from_slice(frame);
        let repaired = repair_opus(&wrap_packets(&ogg, &[&packed])).unwrap();
        assert_pages_crc(&repaired);
        let audio: Vec<_> = ogg_packets(&repaired)
            .unwrap()
            .into_iter()
            .filter(|packet| !packet.starts_with(b"Opus"))
            .collect();
        assert_eq!(audio.len(), 2);
        assert!(audio
            .iter()
            .all(|packet| packet[0] & 0x03 == 0 && packet.len() > 1));
        let wav = wav_from_ogg(&repaired).unwrap();
        assert!(wav.len() > 44);
    }

    fn audio_packets(data: &[u8]) -> Vec<Vec<u8>> {
        let mut packets = Vec::new();
        let mut i = 0usize;
        while i + 27 <= data.len() {
            let segs = data[i + 26] as usize;
            let table = &data[i + 27..i + 27 + segs];
            let payload: usize = table.iter().map(|n| *n as usize).sum();
            let start = i + 27 + segs;
            let bytes = data[start..start + payload].to_vec();
            if !bytes.starts_with(b"OpusHead") && !bytes.starts_with(b"OpusTags") {
                packets.push(bytes);
            }
            i = start + payload;
        }
        packets
    }

    #[test]
    fn a_long_note_is_cut_at_a_pause_without_losing_audio() {
        // 30 seconds of tone with a pause from 11 to 12 seconds.
        let rate = 16_000usize;
        let samples: Vec<i16> = (0..30 * rate)
            .map(|i| {
                let quiet = (11 * rate..12 * rate).contains(&i);
                if quiet {
                    0
                } else {
                    ((i as f32 * 0.17).sin() * 9_000.0) as i16
                }
            })
            .collect();
        let wav = pcm_wav(&samples, rate as u32, 1);
        let seconds = |wav: &[u8]| {
            let (rate, channels, pcm) = wav_pcm(wav).unwrap();
            pcm.len() as f32 / (rate as usize * channels * 2) as f32
        };

        let pieces = split_recording(wav.clone(), 20);
        assert_eq!(pieces.len(), 2);
        assert!((11.0..=12.0).contains(&seconds(&pieces[0])));
        let total: f32 = pieces.iter().map(|piece| seconds(piece)).sum();
        assert!((total - 30.0).abs() < 0.01);

        let ogg = ogg_opus_from_wav(&wav).unwrap();
        let pieces = split_recording(ogg.clone(), 20);
        assert_eq!(pieces.len(), 2);
        let packets = |ogg: &[u8]| ogg_packets(ogg).unwrap().len() - 2;
        let mut total = 0.0;
        for piece in &pieces {
            assert_pages_crc(piece);
            let length = seconds(&wav_from_ogg(piece).unwrap());
            assert!(length <= 20.0);
            total += length;
        }
        assert!((total - seconds(&wav_from_ogg(&ogg).unwrap())).abs() < 0.1);
        assert_eq!(
            packets(&ogg),
            pieces.iter().map(|piece| packets(piece)).sum::<usize>()
        );
    }

    #[test]
    fn a_short_or_unknown_recording_stays_whole() {
        let ogg = tone_ogg();
        assert_eq!(split_recording(ogg.clone(), 60), vec![ogg]);
        assert_eq!(
            split_recording(b"other".to_vec(), 60),
            vec![b"other".to_vec()]
        );
    }
}
