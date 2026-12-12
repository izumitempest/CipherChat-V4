// The porch face of the one route: the Letter, a sheet on a desk (/).
// A server component, thin on purpose: the page loads each face on
// its own (see app/page.tsx), and a face has to be a server component
// for that to split its client code.

import { LetterSite } from "@/components/portfolio/letter";

export default function LetterFace() {
  return <LetterSite />;
}
