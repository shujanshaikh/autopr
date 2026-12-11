import { api } from "@autopr/backend/convex/_generated/api";
import type { Device } from "@autopr/backend/convex/devices";
import { useConvexAuth, useQuery } from "convex/react";
import { createContext, useEffect } from "react";

export function useDevices(enabled = true) {
  const { isAuthenticated } = useConvexAuth();
  return useQuery(api.devices.list, isAuthenticated && enabled ? {} : "skip");
}

export function useDeviceChoice(deviceId: string | undefined, onDeviceChange: (deviceId: string | undefined) => void) {
  const devices = useDevices();
  const selected = devices?.find((device) => device.deviceId === deviceId);
  const unpaired = Boolean(devices && deviceId && !selected);
  useEffect(() => {
    if (unpaired) onDeviceChange(undefined);
  }, [unpaired, onDeviceChange]);
  return { devices, selected };
}

export function linkedPath(device: Device, repoFullName: string | undefined) {
  return device.repositories.find(({ fullName }) => fullName.toLowerCase() === repoFullName?.toLowerCase())?.path;
}

export const machineDescription = ({ hostname, platform, arch }: Device["machine"]) => `${hostname} on ${platform}/${arch}`;

export const ThreadDeviceContext = createContext<Pick<Device, "name" | "online"> | undefined>(undefined);
