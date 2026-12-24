export function SisicMark({ size = 32 }) {
  return (
    <img
      className="sisic-mark"
      width={size}
      height={size}
      src={`${import.meta.env.BASE_URL}favicon.svg?v=line2`}
      alt=""
    />
  );
}
