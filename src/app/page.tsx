import dynamic from "next/dynamic";
import { Suspense } from "react";

// One route, three faces (DESIGN.md §7):
//   /           - the Letter: the porch, a sheet on a desk
//   /?read=1    - the field-notes reader (the cabinet's document)
//   ?app=1      - the live product
//   ?join=CODE  - every invite link's first landing
// The client roots of the letter and the reader additionally hand
// off on hash routes (#/join, #/rooms…), which never round-trip
// the server.
//
// Each face is loaded on its own. The three used to be imported
// statically, so a visitor to the porch downloaded the whole app (and
// somebody opening a room downloaded the porch and the reader). The
// faces are server components (src/components/faces/) for this to
// split: a server component's dynamic import lazy-loads the client
// components under it, a client component's does not.

const LetterFace = dynamic(() => import("@/components/faces/letter"));
const ReaderFace = dynamic(() => import("@/components/faces/reader"));
const AppFace = dynamic(() => import("@/components/faces/app"));

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const wantsApp =
    params.app === "1" ||
    (params.join !== undefined && params.join !== "");

  if (wantsApp) {
    return (
      <Suspense
        fallback={
          <div className="flex min-h-dvh items-center justify-center bg-paper" />
        }
      >
        <AppFace />
      </Suspense>
    );
  }

  // The reader: the long document the porch's cabinet points at.
  // Anchors ride along (?read=1#protocol scrolls on arrival).
  if (params.read === "1") {
    return <ReaderFace />;
  }

  return <LetterFace />;
}
