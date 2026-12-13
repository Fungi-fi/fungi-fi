import { SporeField } from "@/components/art/SporeField";
import { VaultGrid } from "@/components/cards/VaultGrid";
import { ErrorToast } from "@/components/ErrorToast";
import { Header } from "@/components/Header";
import { WalletProvider } from "@/components/wallet/WalletProvider";

export default function Home() {
  return (
    <WalletProvider>
      <SporeField />
      <Header />
      <VaultGrid />
      <ErrorToast />
    </WalletProvider>
  );
}
