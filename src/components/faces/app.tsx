// The app face of the one route: the live product (?app=1, and every
// invite link). A server component, thin on purpose: the page loads
// each face on its own (see app/page.tsx), and a face has to be a
// server component for that to split its client code. The splash
// links are rendered here, server-side, for the same reason they were
// rendered in the page: React hoists them into <head>.

import { AppleSplashLinks } from "@/components/cc/apple-splash";
import CipherChatApp from "@/components/cc/app";

export default function AppFace() {
  return (
    <>
      <AppleSplashLinks />
      <CipherChatApp />
    </>
  );
}
