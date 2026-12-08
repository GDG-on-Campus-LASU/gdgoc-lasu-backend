/**
 * Seed data for the `events` collection, plus the static format blurbs.
 *
 * `eventsSeed` is the input to `npm run db:seed` and nothing else. Requests
 * are served from MongoDB via src/modules/events/repo.ts.
 *
 * The website's `eventFormats` blurbs are deliberately NOT here. They are page
 * copy describing the kinds of thing we run, not records anyone edits per
 * event, so they stay in the website repo where they are rendered.
 */
import type { EventSeed } from '../modules/events/repo.js';

export const eventsSeed: EventSeed[] = [
  {
    id: 'bootcamp-2026',
    title: 'GDGOC LASU Career Bootcamp',
    label: 'Flagship Program',
    summary:
      'Learn in cohorts, ship a real mini-project, and finish with a strong portfolio-ready outcome. Built for beginners and intermediate learners who want direction.',
    dateText: 'Applications open now',
    dateNote: 'Priority review for early registrants',
    startDate: null,
    endDate: null,
    timeText: null,
    duration: '4 Weeks',
    format: 'Hybrid',
    venue: 'LASU Campuses',
    seats: 'Limited Intake',
    accent: 'blue',
    highlights: [
      'Weekly mentor-led sessions and accountability check-ins.',
      'Hands-on tasks across Software, Cloud, AI, and Design tracks.',
      'Final demo day with project showcase and feedback.',
    ],
    cta: { label: 'Secure Your Bootcamp Spot', href: '/register' },
  },
  {
    id: 'builders-jam-2026',
    title: 'Builders Jam 2026',
    label: 'Build Day',
    summary:
      'Three practical sessions in one day: ship a portfolio site, a database-backed web app and a browser game, using Google developer tools and AI-assisted workflows.',
    dateText: 'Friday, 11 December 2026',
    dateNote: 'Selected participants only — confirmations going out now',
    startDate: '2026-12-11',
    endDate: null,
    timeText: null,
    duration: 'One day',
    format: 'To be confirmed',
    venue: 'To be confirmed',
    seats: 'Selected participants',
    accent: 'red',
    highlights: [
      'Build and launch your portfolio website with AI.',
      'Build a database-backed app with AI Studio and Cloud SQL.',
      'Build and launch a web-based game, then deploy it.',
    ],
    cta: { label: 'Read the session breakdown', href: '/blog/builders-jam-2026' },
  },
  {
    id: 'builders-jam-preflight',
    title: 'Builders Jam Pre-flight',
    label: 'Setup Session',
    summary:
      'One hour on Google Meet to get your accounts and tools working before the build day — AI Studio, Firebase, and the Google Cloud Console including Cloud SQL.',
    dateText: 'Wednesday, 9 December 2026',
    dateNote: 'For confirmed Builders Jam participants',
    startDate: '2026-12-09',
    endDate: null,
    timeText: '1 hour',
    duration: '1 hour',
    format: 'Virtual — Google Meet',
    venue: 'Google Meet',
    seats: 'Confirmed participants',
    accent: 'yellow',
    highlights: [
      'Introduction to Google AI Studio and Firebase.',
      'Google Cloud Console and Cloud SQL walkthrough.',
      'Account setup and access verification, so build day is not spent debugging logins.',
    ],
    cta: { label: 'Read the session breakdown', href: '/blog/builders-jam-2026' },
  },];


