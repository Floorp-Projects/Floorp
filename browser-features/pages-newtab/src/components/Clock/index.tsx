import { useEffect, useState } from "react";

export function Clock() {
  const [time, setTime] = useState(new Date());

  useEffect(() => {
    const timer = setInterval(() => {
      setTime(new Date());
    }, 1000);

    return () => clearInterval(timer);
  }, []);

  const hours = time.getHours().toString().padStart(2, "0");
  const minutes = time.getMinutes().toString().padStart(2, "0");
  // Reuse the clock tick so an idle new tab can stop VSync between updates.
  const colonDimmed = time.getSeconds() % 2 !== 0;

  return (
    <div className="bg-gray-800/50 backdrop-blur-sm rounded-lg shadow-sm p-3">
      <div className="flex items-center gap-3">
        <div className="text-2xl font-medium text-white tabular-nums tracking-wide">
          {hours}
          <span
            className={`mx-0.5 ${
              colonDimmed ? "opacity-50 motion-reduce:opacity-100" : ""
            }`}
          >
            :
          </span>
          {minutes}
        </div>
        <div className="flex flex-col text-right">
          <div className="text-sm font-medium text-gray-200">
            {time.toLocaleDateString(undefined, {
              weekday: "short",
            })}
          </div>
          <div className="text-xs text-gray-400">
            {time.toLocaleDateString(undefined, {
              month: "numeric",
              day: "numeric",
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
