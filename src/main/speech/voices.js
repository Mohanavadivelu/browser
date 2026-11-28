// @ts-check
'use strict';

// Kokoro-82M v1.0's English voices: id, name, accent and the model card's overall grade. The
// second letter of the id is f (female) or m (male); the first is a (American) or b (British).
const VOICES = Object.freeze([
  ['af_heart', 'Heart', 'A'], ['af_bella', 'Bella', 'A-'], ['af_nicole', 'Nicole', 'B-'], ['af_aoede', 'Aoede', 'C+'],
  ['af_kore', 'Kore', 'C+'], ['af_sarah', 'Sarah', 'C+'], ['af_alloy', 'Alloy', 'C'], ['af_nova', 'Nova', 'C'],
  ['af_sky', 'Sky', 'C-'], ['am_fenrir', 'Fenrir', 'C+'], ['am_michael', 'Michael', 'C+'], ['am_puck', 'Puck', 'C+'],
  ['am_echo', 'Echo', 'D'], ['am_eric', 'Eric', 'D'], ['am_liam', 'Liam', 'D'], ['am_adam', 'Adam', 'F+'],
  ['bf_emma', 'Emma', 'B-'], ['bf_isabella', 'Isabella', 'C'], ['bf_alice', 'Alice', 'D'], ['bf_lily', 'Lily', 'D'],
  ['bm_fable', 'Fable', 'C'], ['bm_george', 'George', 'C'], ['bm_lewis', 'Lewis', 'D+'], ['bm_daniel', 'Daniel', 'D'],
].map(([id, name, grade]) => Object.freeze({
  id, name, grade, british: id[0] === 'b', gender: id[1] === 'f' ? 'Female' : 'Male', accent: id[0] === 'b' ? 'British English' : 'American English',
})));

const DEFAULT_VOICE = 'af_heart';
const voiceById = (id) => VOICES.find((voice) => voice.id === id) ?? null;
const isVoice = (id) => voiceById(id) !== null;

// Said when a voice is tried in Settings.
const PREVIEW = 'Hello! This is how I sound when I read a page aloud for you.';

module.exports = { VOICES, DEFAULT_VOICE, voiceById, isVoice, PREVIEW };
