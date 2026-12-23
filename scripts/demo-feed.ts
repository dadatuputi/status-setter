// Writes an invented travel feed, dated from today, for trying the page locally:
//   node scripts/demo-feed.ts > .cache/demo/demo.ics
import { ics } from "../test/helpers.ts";
const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
const at = (n: number, hm: string) => `${day(n)}T${hm}:00`;
const PT = "America/Los_Angeles";
process.stdout.write(ics([
  { summary: "Reservation at Example Inn", location: "100 El Camino Real  Sunnyvale", start: day(1), end: day(4) },
  { summary: "UA 101 PDX to SFO", start: at(1, "09:00"), end: at(1, "10:56"), tzid: PT },
  { summary: "Site visit", location: "4100 Wilshire Blvd, Los Angeles, CA 90010", start: at(2, "09:00"), end: at(2, "16:00"), tzid: PT },
  { summary: "AA 105 SFO to LAX", start: at(2, "07:00"), end: at(2, "08:30"), tzid: PT },
  { summary: "AA 106 LAX to SFO", start: at(2, "18:00"), end: at(2, "19:30"), tzid: PT },
  { summary: "Weekly call", location: "https://example.zoom.us/j/1", start: at(3, "11:00"), end: at(3, "12:00"), tzid: PT },
  { summary: "UA 102 SFO to PDX", start: at(3, "20:50"), end: at(3, "22:45"), tzid: PT },
  { summary: "Hotel", location: "500 Water St SW, Washington, DC 20024", start: day(8), end: day(11) },
  { summary: "Your Itinerary: PDX-DCA, ABC123", start: `${day(8)}T07:00:00`, end: `${day(8)}T15:30:00`, tzid: PT },
  { summary: "Your Itinerary: DCA-PDX, ABC123", start: `${day(10)}T18:00:00`, end: `${day(10)}T20:40:00`, tzid: "America/New_York" },
]));
