import type { ModuleClientFactory, ModuleGameNoticeProps, ModuleNoticeProps } from "@matchdesk/module-sdk";
import { setHost } from "./client/host";
import { GameOwners } from "./client/library/GameOwners";
import { LibrarySection } from "./client/library/LibrarySection";
import { GameAccountsPrompt } from "./client/presence/GameAccountsPrompt";
import { GameAccountsSection } from "./client/presence/GameAccountsSection";
import { PresencePanel } from "./client/presence/PresencePanel";

function Page() {
  return <PresencePanel />;
}

/** Profil › Spielkonten (bis 0.16 im Kern unter #login/spielkonten). */
function Profile() {
  return (
    <>
      <GameAccountsSection />
      <LibrarySection />
    </>
  );
}

/** „Wer hat das Spiel?“ unter jeder Runde und in Spiel-Abstimmungen (Manifest `gameNotice`). */
function GameNotice({ user, gameTitle, mainEventId, gameEventId, joinedCount }: ModuleGameNoticeProps) {
  return <GameOwners userId={user.id} gameTitle={gameTitle} mainEventId={mainEventId} gameEventId={gameEventId} joinedCount={joinedCount ?? null} />;
}

/** Startseite: fragt nach fehlenden Spielkonten, bis sie gepflegt oder „nicht mehr fragen“ ist. */
function Notice({ user }: ModuleNoticeProps) {
  return <GameAccountsPrompt currentUserId={user.id} />;
}

const createModule: ModuleClientFactory = (host) => {
  setHost(host);
  return { Page, Profile, Notice, GameNotice };
};

export default createModule;
