// The reader face of the one route: the field-notes reader, the
// cabinet's document (?read=1). A server component, thin on purpose:
// the page loads each face on its own (see app/page.tsx), and a face
// has to be a server component for that to split its client code.

import { ReaderSite } from "@/components/portfolio/site";

export default function ReaderFace() {
  return <ReaderSite />;
}
