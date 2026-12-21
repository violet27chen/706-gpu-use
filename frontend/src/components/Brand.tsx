interface BrandProps {
  large?: boolean
}

export function Brand({ large = false }: BrandProps) {
  return (
    <div className="flex min-w-0 items-center gap-3">
      <img
        src="/logo.svg"
        alt="706"
        draggable={false}
        className={`shrink-0 select-none ${large ? 'h-11 w-11' : 'h-8 w-8'}`}
      />
      <div className={`truncate font-semibold tracking-[0.02em] ${large ? 'text-[18px]' : 'text-[14px]'}`}>
        706工坊算力平台
      </div>
    </div>
  )
}
