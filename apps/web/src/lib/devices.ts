import { api } from "@autopr/backend/convex/_generated/api";
import type { Device } from "@autopr/backend/convex/devices";
import { useConvexAuth, useQuery } from "convex/react";
import { createContext } from "react";

export function useDevices() {
  const { isAuthenticated } = useConvexAuth();
  return useQuery(api.devices.list, isAuthenticated ? {} : "skip");
}

export function linkedPath(device: Device, repoFullName: string | undefined) {
  return device.repositories.find(({ fullName }) => fullName.toLowerCase() === repoFullName?.toLowerCase())?.path;
}

export const machineDescription = ({ hostname, platform, arch }: Device["machine"]) => `${hostname} on ${platform}/${arch}`;

export const ThreadDeviceContext = createContext<Pick<Device, "name" | "online"> | undefined>(undefined);
