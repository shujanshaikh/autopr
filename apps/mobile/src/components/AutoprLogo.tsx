import { View } from "react-native";
import { Path, Svg } from "react-native-svg";

import { useAppTheme } from "../hooks/useAppTheme";

export function AutoprLogo() {
  const theme = useAppTheme();
  return (
    <View
      accessible
      accessibilityLabel="Autopr"
      accessibilityRole="image"
      style={{ flexDirection: "row", alignItems: "center", gap: 12 }}
    >
      <Svg width={40} height={40} viewBox="-2.4 -2.4 12.8 12.8">
        <Path
          fill={theme.ink}
          fillRule="evenodd"
          d="M.5 -2.4H7.5A2.9 2.9 0 0 1 10.4 .5V7.5A2.9 2.9 0 0 1 7.5 10.4H.5A2.9 2.9 0 0 1 -2.4 7.5V.5A2.9 2.9 0 0 1 .5 -2.4ZM2 0H4C6.209 0 8 1.791 8 4V8H2V7H1V6H0V2H1V1H2ZM4 2H3V3H2V5H3V6H4C5.105 6 6 5.105 6 4C6 2.895 5.105 2 4 2Z"
        />
      </Svg>
      <Svg width={102} height={28} viewBox="0 -3 51 14" fill={theme.ink}>
        <Path d="M36 4C36 1.791 37.791 0 40 0C42.209 0 44 1.791 44 4C44 6.209 42.209 8 40 8H38V11H36ZM2 0H6V1H7V2H8V8H2V7H1V6H0V2H1V1H2ZM28 0H30C32.209 0 34 1.791 34 4C34 6.209 32.209 8 30 8H28V7H27V6H26V2H27V1H28ZM10 0H12V5H13V6H15V5H16V0H18V6H17V7H16V8H12V7H11V6H10ZM20 -3H22V0H25V2H22V5H23V6H25V8H22V7H21V6H20V2H19V0H20ZM46 8V4C46 1.791 47.791 0 50 0H51V2H50C48.895 2 48 2.895 48 4V8ZM40 2C38.895 2 38 2.895 38 4C38 5.105 38.895 6 40 6C41.105 6 42 5.105 42 4C42 2.895 41.105 2 40 2ZM30 2H29V3H28V5H29V6H30C31.105 6 32 5.105 32 4C32 2.895 31.105 2 30 2ZM5 2H3V3H2V5H3V6H5V5H6V3H5Z" />
      </Svg>
    </View>
  );
}
