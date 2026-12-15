export const mobileChannels = ["telegram", "whatsapp"] as const;
export type MobileChannel = typeof mobileChannels[number];

export interface MobileRoute {
  sender: string;
  roomId: string;
  approvals: boolean;
}

export interface MobileConnection {
  routes: MobileRoute[];
  phoneNumberId?: string;
  active: boolean;
  lastReceived?: number;
  lastSent?: number;
  sendFailed?: boolean;
  registered?: boolean;
}

export interface MobileChatSettings {
  rooms: { id: string; name: string }[];
  connections: Partial<Record<MobileChannel, MobileConnection>>;
  callback: Record<MobileChannel, string>;
  publicReceiver: boolean;
}

export type MobileDecision = "allow" | "deny";
export interface MobileUpdate {
  id: string;
  sender: string;
  callbackId?: string;
  content: { text: string } | { decision: MobileDecision; ticket: string };
}
